import { signal, untracked } from '@angular/core';
import { createWatch, SIGNAL } from '@angular/core/primitives/signals';
import { TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';
import { createHlcClock } from './hlc';
import type { StoreOp } from './op-log';
import {
  defaultFold,
  OP_PROTO_VERSION,
  opSync,
  type Dot,
  type DotFrontier,
  type FoldPolicyEntry,
  type OpEnvelope,
  type OpSyncCheckpoint,
} from './op-sync';

// The rules of `own-write.model.spec.ts`, pointed at the real `opSync`: a replica with a scope
// open, that is `override` (a bump) or `commitScope` (a frontier). Rule numbers are that file's.
//
//   5  nobody is told under a scope's conditions, and they take no write that is not the scope's;
//      a scope is stopped when something still waits as its conditions would come back, and a
//      stopped scope refuses every call that writes
//   6  a scope is whole or not at all, in the document too; asked code may not write the document
//      during a take-up under a scope's conditions, nor during a receive or a seed made in a body
//   1  its numbers, under a scope
//   8  a restore is refused whenever a scope is open
//  10  what a set back left shown is owed: it is never sent, and every call begins with one more try to
//      set the document right, as does the end of the call that left it. Only what waited as the scope
//      stopped is no write of the body (`waits`). It is an own write that has no number yet: the first
//      call that takes writes up takes it first, whatever the document shows by then. So in the end
//      all is as if the first set back had held
//
// A set back that does not hold is run twice (`leaves`): in a document that takes the next try, and
// in one that keeps what was left shown. There it stays shown and unsent, `settled` is `false`, and
// an `override`, a `commitScope` and an `emitOps` raise, until the document lets go. What waited is
// sent by the next flush all the same. What is owed is what a peer shows that was sent the same.
//
// The last blocks, code that runs while a call reads what it was handed and a hook that stops the
// scope, rest on no rule of that file: such a write goes back alone, as the body's own write is not
// taken up yet, and a stopped scope takes nothing for the call the hook ran in.
//
// A scenario is a setup with one call under test, and one test per promise about what a caller can
// see after it. `RED` lists the promises the store does not keep yet: each runs under `it.fails`,
// so the file is green while the defect stands and turns red when it is fixed. Fixing one means
// removing its line from `RED`. As `it.fails` takes any failure for the one it means, each scenario
// also has a test that what it arms was met. Where a defect keeps the store from reaching it, that
// test is in `RED` too.
//
// What a write was made under is read off its envelope. A peer has written every path (`BASE`), and
// the frontier of every commit is older than that. So a write with a bump has an epoch above 0, a
// write of a commit does not cite the peer, and a plain write cites it at epoch 0.
//
// NON-COVERAGE: everything the model lists, and here also
// - what the companion file of a replica with no scope holds
// - a scope that ends, without a driver, while a write of a scope inside it whose body threw waits
//   for the tick
// - a getter that writes only once the emission it belongs to is being stamped
// - arrays, nested paths and deletes, but for a few in a set back that does not hold; merge
//   policies, forks and every transport
// - the warning of a document that takes back a write nobody read

type Doc = Record<string, unknown>;
type Mode = 'driver' | 'effect';
type Place =
  | 'added'
  | 'floor'
  | 'next'
  | 'observe'
  | 'fold'
  | 'root-fold'
  | 'equal'
  | 'read'
  | 'document-watcher'
  | 'behind-watcher'
  | 'first-subscriber'
  | 'second-subscriber'
  | 'getter'
  | 'gap-hook';

const DRIVER: readonly Mode[] = ['driver'];
const EFFECT: readonly Mode[] = ['effect'];
const BOTH: readonly Mode[] = ['driver', 'effect'];

const HIGH = Number.MAX_SAFE_INTEGER;
const START = (): Doc => ({ a: 0, b: 0, c: 0, d: 0, e: 0 });

/** "scenario · promise", with the mode before it when only that mode is red. */
const RED: ReadonlySet<string> = new Set<string>();
const isRed = (mode: Mode, name: string): boolean =>
  RED.has(name) || RED.has(`${mode} · ${name}`);

class ArmedRaise extends Error {}

/** What `call` threw, or undefined. */
const thrownBy = (call: () => void): unknown => {
  try {
    call();
    return undefined;
  } catch (error) {
    return error;
  }
};

/** The replica's own error: not one a scenario armed, and not Angular's. */
const expectOwnError = (error: unknown): void => {
  expect(error).toBeInstanceOf(Error);
  expect(error).not.toBeInstanceOf(ArmedRaise);
  expect((error as Error).message).not.toMatch(/^NG0|notification phase/);
};

type Write = {
  readonly p: number;
  readonly epoch?: number;
  readonly origin?: string;
};
const envelope = (
  version: number,
  values: Doc,
  { p, epoch = 0, origin = 'q' }: Write,
): OpEnvelope => ({
  proto: OP_PROTO_VERSION,
  instance: 'g',
  origin,
  writer: origin,
  version,
  hlc: { p, l: 0 },
  policyVersion: 0,
  ops: Object.entries(values).map(([key, next]) => ({
    kind: 'set',
    path: [key],
    next,
    cites: [],
    epoch,
  })),
});

/** An own envelope of an earlier life. */
const earlier = (
  version: number,
  values: Doc,
  epoch = 0,
  p = 1000 * version,
): OpEnvelope => envelope(version, values, { p, epoch, origin: 'me' });

type Options = {
  readonly origin?: string;
  readonly start?: Doc;
  /** The caller keeps the floors, from what the first subscriber heard; `floors()` is empty. */
  readonly callerFloors?: boolean;
  readonly arrays?: 'unit' | 'index';
  /**
   * Where a set of the replica did not hold and the document shows the value of one of these, it
   * keeps it from the next set on: it calls that value and the one that is owed there equal.
   */
  readonly keeps?: readonly Left[];
};
const GETTER = Symbol('answered by a getter');
/** What is at `path`, without asking a getter there. */
const at = (doc: unknown, [key, ...rest]: readonly string[]): unknown => {
  if (key === undefined || !doc || typeof doc !== 'object') return doc;
  const there = Object.getOwnPropertyDescriptor(doc, key);
  return there?.get ? GETTER : at(there?.value, rest);
};
const placesOf = (value: unknown, path: readonly string[] = []): string[][] =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? Object.entries(value).flatMap(([key, v]) => placesOf(v, [...path, key]))
    : [[...path]];
const isSame = (a: unknown, b: unknown): boolean =>
  JSON.stringify(a) === JSON.stringify(b);
/** A place where a set back leaves a value shown that is not the one owed there. */
type Left = {
  readonly path: readonly string[];
  readonly shown: unknown;
  readonly owed: unknown;
};
const leftOf = (shown: Doc, owed: Doc): readonly Left[] =>
  [...placesOf(shown), ...placesOf(owed)]
    .map((path) => ({ path, shown: at(shown, path), owed: at(owed, path) }))
    .filter((place) => !isSame(place.shown, place.owed));

function replica(mode: Mode, opt: Options = {}) {
  let due: {
    place: Place;
    skip: number;
    times: number;
    act: (told?: OpEnvelope) => void;
  } | null = null;
  let met = 0;
  let refusing = 0;
  let failing: { skip: number; times: number } | null = null;
  const places = opt.keeps ?? [];
  let kept: readonly Left[] = [];
  let willKeep: readonly Left[] = [];
  const isLeftAt = (doc: Doc, { path, shown }: Left): boolean => {
    const value = at(doc, path);
    return value === GETTER || isSame(value, shown);
  };
  const keeps = (shown: Doc, next: Doc): boolean =>
    kept.some(
      (place) =>
        isLeftAt(shown, place) && isSame(at(next, place.path), place.owed),
    );
  let isAsked = false;
  const keepShown = (): void => {
    const shown = untracked(source);
    willKeep = places.filter(
      (place) => kept.includes(place) || isLeftAt(shown, place),
    );
  };
  const raises: ArmedRaise[] = [];
  const reach = (place: Place, told?: OpEnvelope): void => {
    if (due?.place !== place) return;
    if (due.skip-- > 0) return;
    const { act } = due;
    if (--due.times <= 0) due = null;
    met++;
    act(told);
  };

  const heard: readonly [OpEnvelope[], OpEnvelope[]] = [[], []];

  const source = signal<Doc>(opt.start ?? START(), {
    equal: (a, b) => {
      reach('equal');
      if (Object.is(a, b)) return true;
      if (refusing === 0) return keeps(a, b);
      refusing--;
      met++;
      return true;
    },
  });
  /**
   * The source as the replica is given it: a read of it is asked code too. What is armed for the
   * comparator is met by a set: asked apart from one, it only tells objects apart.
   */
  const document = Object.assign(
    () => {
      reach('read');
      if (failing && failing.skip-- <= 0) {
        if (--failing.times <= 0) failing = null;
        met++;
        throw new ArmedRaise('the document cannot be read');
      }
      return source();
    },
    source,
    {
      [SIGNAL]: {
        ...(source[SIGNAL] as object),
        equal: (a: Doc, b: Doc) => Object.is(a, b) || keeps(a, b),
      },
      set: (next: Doc): void => {
        if (isAsked) keepShown();
        isAsked = false;
        kept = willKeep;
        try {
          source.set(next);
        } finally {
          if (untracked(source) !== next) keepShown();
        }
      },
    },
  );
  const clock = createHlcClock(() => 100);
  const foldAs =
    (place: Place): FoldPolicyEntry['fold'] =>
    (siblings, ctx) => {
      reach(place);
      return defaultFold(siblings, ctx);
    };
  const make = () =>
    opSync(document, {
      writer: opt.origin ?? 'me',
      origin: opt.origin ?? 'me',
      instance: 'g',
      clock: {
        next: () => {
          reach('next');
          return clock.next();
        },
        observe: (remote) => {
          reach('observe');
          clock.observe(remote);
        },
      },
      ...(mode === 'driver'
        ? { driver: () => ({ destroy: () => undefined }) }
        : {}),
      folds: [
        { path: 'a', fold: foldAs('fold') },
        { path: [], fold: foldAs('root-fold') },
      ],
      emit: {
        added: () => {
          reach('added');
          return 'whole';
        },
        ...(opt.arrays ? { arrays: opt.arrays } : {}),
      },
      onGap: () => reach('gap-hook'),
      ...(opt.callerFloors
        ? {
            emissionFloor: (path) => {
              reach('floor');
              return Math.max(
                0,
                ...heard[0]
                  .flatMap((env) => env.ops)
                  .filter((op) => op.path.join('.') === path.join('.'))
                  .map((op) => op.epoch),
              );
            },
          }
        : {}),
    });
  const sync = mode === 'driver' ? make() : TestBed.runInInjectionContext(make);
  if (mode === 'effect') TestBed.tick();

  sync.subscribe((env) => {
    heard[0].push(env);
    reach('first-subscriber', env);
  });
  sync.subscribe((env) => {
    heard[1].push(env);
    reach('second-subscriber', env);
  });
  const given: OpEnvelope[] = [];

  /** `act` runs the next time `place` is reached; a watcher looks as it is armed. */
  const arm = (
    place: Place,
    act: (told?: OpEnvelope) => void,
    { skip = 0, times = 1 }: { skip?: number; times?: number } = {},
  ): void => {
    if (place === 'document-watcher')
      createWatch(
        () => void source(),
        () => reach(place),
        true,
      ).run();
    if (place === 'behind-watcher')
      createWatch(
        () => void sync.behind(),
        () => reach(place),
        true,
      ).run();
    due = { place, act, skip, times };
  };

  return {
    source,
    sync,
    heard,
    raises,
    arm,
    raiseAt: (
      place: Place,
      more?: { readonly skip?: number; readonly times?: number },
    ): void =>
      arm(
        place,
        () => {
          const error = new ArmedRaise(`${place} raised`);
          raises.push(error);
          throw error;
        },
        more,
      ),
    disarm: (): void => {
      due = null;
    },
    /** The next `times` sets of another object are not installed: they are called equal. */
    refuseSets: (times = 1): void => {
      refusing = times;
    },
    takesSets: (): void => {
      refusing = 0;
    },
    /** The replica's reads of the document raise, `times` in a row and after `skip` more. */
    failReads: (skip: number, times: number): void => {
      failing = { skip, times };
    },
    readsAgain: (): void => {
      failing = null;
    },
    /** It keeps what it shows as the next set of the replica comes. */
    keepsFromNow: (): void => {
      isAsked = true;
    },
    keepsNothing: (): void => {
      kept = willKeep = [];
    },
    reach,
    met: (): number => met,
    shown: (): Doc => ({ ...untracked(source) }),
    write: (values: Doc): void => source.update((d) => ({ ...d, ...values })),
    receive: (env: OpEnvelope): void => {
      given.push(env);
      sync.receive(env);
    },
    emit: (values: Doc, more?: { readonly bump?: boolean }): void =>
      sync.emitOps(
        Object.entries(values).map(([key, next]) => ({
          kind: 'set',
          path: [key],
          next,
        })),
        more,
      ),
    /** What the replica holds, by reads that take nothing up. */
    held: () => ({
      numbers: sync.watermark(),
      applied: sync.appliedFrontier(),
      floors: sync.floors(),
      registers: [...sync.liveUnder([])]
        .map((reg) => ({
          path: reg.path.join('.'),
          siblings: reg.siblings.map((s) => [
            s.origin,
            s.hlc,
            s.kind,
            s.value,
            s.epoch,
          ]),
        }))
        .sort((a, b) => (a.path < b.path ? -1 : 1)),
    }),
    /** The peers' envelopes the replica was handed and holds. */
    taken: (): OpEnvelope[] =>
      given.filter((e) => (sync.watermark()[e.origin] ?? 0) >= e.version),
  };
}

type Replica = ReturnType<typeof replica>;

/** Version and values of each envelope a subscriber was called with, in order. */
const told = (r: Replica, subscriber: 0 | 1): [number, Doc][] =>
  r.heard[subscriber].map((env) => [
    env.version,
    Object.fromEntries(
      env.ops.map((op) => [
        op.path.join('.'),
        op.kind === 'set' ? op.next : op.kind,
      ]),
    ),
  ]);
const peerWith = (
  envs: readonly OpEnvelope[],
  start: Doc = START(),
): Replica => {
  const peer = replica('driver', { origin: 'peer', start });
  for (const env of envs) peer.receive(env);
  return peer;
};
const checkpoint = (...envs: readonly OpEnvelope[]): OpSyncCheckpoint<Doc> =>
  peerWith(envs).sync.snapshot() as OpSyncCheckpoint<Doc>;

const expectAtRest = (r: Replica, start?: Doc): void => {
  r.disarm();
  r.sync.flush();
  expect(r.sync.behind()).toBe(false);
  expect(peerWith([...r.taken(), ...r.heard[0]], start).shown()).toEqual(
    r.shown(),
  );
};

/** Subscribers are gone from an ended replica, so what shows it is what later calls write. */
const expectEnded = (r: Replica): void => {
  r.disarm();
  const before = r.held();
  const shown = r.shown();
  thrownBy(() => r.emit({ b: 71 }));
  thrownBy(() => r.receive(envelope(9, { c: 72 }, { p: 90, origin: 'z' })));
  expect(r.shown()).toEqual(shown);
  expect(r.held()).toEqual(before);
  r.write({ b: 73 });
  thrownBy(() => r.sync.flush());
  expect(r.held()).toEqual(before);
};

type Ran = {
  readonly r: Replica;
  /** What the call under test threw. */
  readonly threw?: unknown;
};

const named = new Set<string>();
function scenario<X extends Ran>(s: {
  readonly name: string;
  readonly modes?: readonly Mode[];
  readonly run: (mode: Mode) => X;
  readonly promises: Readonly<Record<string, (x: X, mode: Mode) => void>>;
  /** Nothing is armed: the scenario has no raise or act that must be met. */
  readonly unarmed?: true;
  /** How many armed raises and acts it needs, when more than one. */
  readonly meets?: number;
  /** The replica lives, so it must come to rest. */
  readonly rests?: true;
}): void {
  const { rests } = s;
  const promises: typeof s.promises = {
    ...(s.unarmed
      ? {}
      : {
          'what is armed is met': (x) =>
            expect(x.r.met()).toBeGreaterThanOrEqual(s.meets ?? 1),
        }),
    ...s.promises,
    ...(rests
      ? { 'one clean flush later it is at rest': (x) => expectAtRest(x.r) }
      : {}),
  };
  describe(s.name, () => {
    for (const mode of s.modes ?? DRIVER) {
      for (const [promise, check] of Object.entries(promises)) {
        named.add(`${s.name} · ${promise}`);
        named.add(`${mode} · ${s.name} · ${promise}`);
        (isRed(mode, `${s.name} · ${promise}`) ? it.fails : it)(
          `${mode} · ${promise}`,
          () => check(s.run(mode), mode),
        );
      }
    }
  });
}

type Kind = 'override' | 'commitScope';
/** What a write was made under, as its envelope shows it. */
type How = 'plain' | 'bump' | 'unseen' | 'mixed' | 'seed';
const SCOPES: readonly { readonly kind: Kind; readonly how: How }[] = [
  { kind: 'override', how: 'bump' },
  { kind: 'commitScope', how: 'unseen' },
];

const PEERS: Doc = { a: 5, b: 6, c: 7, d: 8, e: 9 };
const BASE = envelope(1, PEERS, { p: 10 });
/** A later write of another peer. */
const later = (version: number, values: Doc): OpEnvelope =>
  envelope(version, values, { p: 20 + version, origin: 'x' });

/** A replica that holds `BASE`, and a frontier from before it. */
const scoped = (mode: Mode, opt?: Options) => {
  const r = replica(mode, opt);
  const frontier: DotFrontier = r.sync.captureFrontier();
  r.receive(BASE);
  return {
    ...r,
    open: (kind: Kind, body: () => void): void =>
      kind === 'override'
        ? r.sync.override(body)
        : r.sync.commitScope(frontier, body),
  };
};
type Scoped = ReturnType<typeof scoped>;

const howOf = (env: OpEnvelope): How => {
  if (env.seed) return 'seed';
  if (env.ops.every((op) => op.epoch > 0)) return 'bump';
  if (env.ops.some((op) => op.epoch > 0)) return 'mixed';
  const citing = env.ops.filter((op) => op.cites.some((c) => c.origin === 'q'));
  if (citing.length === env.ops.length) return 'plain';
  return citing.length ? 'mixed' : 'unseen';
};
type Sent = [number, Doc, How];
/** Version, values and conditions of what each subscriber was called with, in order. */
const sent = (r: Replica, subscriber: 0 | 1 = 0): Sent[] =>
  told(r, subscriber).map(([version, values], i) => [
    version,
    values,
    howOf(r.heard[subscriber][i]),
  ]);
const expectSent = (r: Replica, envs: readonly Sent[]): void => {
  expect([sent(r, 0), sent(r, 1)]).toEqual([envs, envs]);
};
/** What a subscriber writes as a flush tells it goes out with the next one. */
const expectSentInTheEnd = (r: Replica, envs: readonly Sent[]): void => {
  r.disarm();
  r.sync.flush();
  r.sync.flush();
  expectSent(r, envs);
};

/** The next write of the app, at a path of its own, goes out plain and alone. */
const expectNextGoesOut = (
  r: Replica,
  key: string,
  envs: readonly Sent[],
): readonly Sent[] => {
  // a peer writes that path first: a plain write is told by its citing it
  const next = (r.sync.watermark()['q'] ?? 0) + 1;
  r.receive(envelope(next, { [key]: 0 }, { p: 90 }));
  r.write({ [key]: 1 });
  const all: readonly Sent[] = [
    ...envs,
    [envs.length + 1, { [key]: 1 }, 'plain'],
  ];
  expectSentInTheEnd(r, all);
  return all;
};

/**
 * Nothing is left shown, and nothing was sent but `envs`: the document shows `shown`, and so does a
 * peer that holds the same. `late`: the document could not be read as the call ended, so it is one
 * flush later that it is set right.
 */
const expectSettled = (
  r: Replica,
  shown: Doc,
  envs: readonly Sent[] = [],
  { late, key = 'f' }: { late?: true | 'maybe'; key?: string } = {},
): void => {
  r.disarm();
  if (late) {
    if (late === true) expect(r.sync.settled()).toBe(false);
    r.sync.flush();
  }
  expect(r.shown()).toEqual(shown);
  expect(r.sync.settled()).toBe(true);
  expectSentInTheEnd(r, envs);
  expect(r.shown()).toEqual(shown);
  expect(r.sync.behind()).toBe(false);
  expectNextGoesOut(r, key, envs);
  expect(r.shown()).toEqual({ ...shown, [key]: 1 });
  // a seed starts over: what came before it is not in it
  const isSeeded = envs.some(([, , how]) => how === 'seed');
  const taken = isSeeded ? r.taken().slice(-1) : r.taken();
  expect(peerWith([...taken, ...r.heard[0]]).shown()).toEqual(r.shown());
};

/** What is written under conditions raises over what is left shown, and writes nothing. */
const expectRefusedOverLeft = (r: Replica): void => {
  const before = state(r);
  const calls = r.heard[0].length;
  let ran = 0;
  const body = (): void => {
    ran++;
    r.write({ b: 61 });
  };
  for (const call of [
    () => r.sync.override(body),
    () => r.sync.commitScope(r.sync.captureFrontier(), body),
    () => r.emit({ b: 62 }),
    () => r.emit({ b: 63 }, { bump: true }),
  ]) {
    const threw = thrownBy(call);
    expectOwnError(threw);
    expect((threw as Error).message).toContain('could not take back');
  }
  expect(ran).toBe(0);
  expect(state(r)).toEqual(before);
  expect(r.heard[0]).toHaveLength(calls);
};

/** What a subscriber wrote and waited as the scope stopped, by path, and how it goes out. */
type Waiting = readonly [values: Doc, how: 'plain' | 'unseen'];
const setAt = (
  doc: unknown,
  [key, ...rest]: readonly string[],
  value: unknown,
): unknown => {
  if (key === undefined) return value;
  const out = Array.isArray(doc) ? [...doc] : { ...(doc as Doc) };
  const next = rest.length ? setAt((out as Doc)[key], rest, value) : value;
  if (next === 'delete') delete (out as Doc)[key];
  else (out as Doc)[key] = next;
  return out;
};
/** What the document shows once what waits is back on top of what the registers hold. */
const withWaiting = (owed: Doc, waits?: Waiting): Doc =>
  Object.entries(waits?.[0] ?? {}).reduce(
    (doc, [path, value]) => setAt(doc, path.split('.'), value) as Doc,
    owed,
  );
const sentAfter = (envs: readonly Sent[], waits?: Waiting): readonly Sent[] =>
  waits ? [...envs, [envs.length + 1, ...waits]] : envs;

/**
 * The document keeps what a set back left shown. No flush sends it, the app is told, a checkpoint
 * does not hold it, no scope and no emission is made over it, and a write of the app goes out without
 * it. What waited is an own write like any other: the first flush sends it, whatever the document
 * shows, and a checkpoint holds it. Once the document lets go, the next call sets it right.
 */
const expectLeft = (
  r: Replica,
  shown: Doc,
  before: Doc,
  sentBefore: readonly Sent[] = [],
  waits?: Waiting,
): void => {
  const owed = withWaiting(before, waits);
  const envs = sentAfter(sentBefore, waits);
  r.disarm();
  r.sync.flush();
  expect(r.shown()).toEqual(shown);
  expectSentInTheEnd(r, envs);
  expect(r.shown()).toEqual(shown);
  expect(r.sync.behind()).toBe(false);
  expect(r.sync.settled()).toBe(false);
  expect(r.sync.snapshot().root).toEqual(owed);
  expectRefusedOverLeft(r);
  const all = expectNextGoesOut(r, 'f', envs);
  expect(r.shown()).toEqual({ ...shown, f: 1 });
  expect(r.sync.settled()).toBe(false);
  r.keepsNothing();
  r.sync.flush();
  expectSettled(r, { ...owed, f: 1 }, all, { key: 'g' });
};

/** The own versions, the registers, the floors, the document and its pending state. */
const state = (r: Replica) => ({
  held: r.held(),
  shown: r.shown(),
  behind: r.sync.behind(),
});

/** What was sent, by path. */
const valuesOf = (envs: readonly Sent[]): Doc =>
  Object.assign({}, ...envs.map(([, values]) => values));

/**
 * A scenario in which a set back does not hold, twice. In the first the document takes the next try,
 * which is made as the call ends. In the second it keeps what was left shown.
 */
function leaves<X extends Ran>(s: {
  readonly name: string;
  readonly modes?: readonly Mode[];
  readonly run: (mode: Mode, opt: Options) => X;
  readonly promises: Readonly<Record<string, (x: X, mode: Mode) => void>>;
  readonly meets?: number;
  /** What is left shown, among all that is. */
  readonly shown: Doc;
  readonly sent?: readonly Sent[];
  /** The same, where a document that keeps the rest gives the write another path. */
  readonly sentBeside?: readonly Sent[];
  /**
   * What a subscriber wrote and waited as the scope stopped, whatever became of it since: it still
   * waits as the call ends, and goes out plain once the document is set right.
   */
  readonly waits?: Doc;
  /** `unseen` where nothing is held at its path: then a plain write cites nothing. */
  readonly waitsHow?: 'plain' | 'unseen';
  /** What the registers hold as the call ends: with `waits` on top, what the document should show. */
  readonly owed: Doc;
  /** The document cannot be read as the call ends, or it depends on how often it is read. */
  readonly late?: true | 'maybe';
}): void {
  const {
    name,
    run,
    promises,
    shown,
    owed,
    sent: envs = [],
    sentBeside,
    waits: waited,
    waitsHow = 'plain',
    late,
    ...rest
  } = s;
  const waits: Waiting | undefined = waited && [waited, waitsHow];
  const stillWaits = (covers: 'behind' | 'settled'): typeof promises =>
    waits
      ? {
          'what waited as the scope stopped is not sent as the call ends, and the app is told':
            ({ r }) => {
              expectSent(r, envs);
              r.disarm();
              expect(r.sync[covers]()).toBe(covers === 'behind');
            },
        }
      : {};
  scenario({
    ...rest,
    name,
    run: (mode) => run(mode, {}),
    promises: {
      ...promises,
      ...stillWaits(late === true ? 'settled' : 'behind'),
      [late
        ? 'the first call that can read the document sets it right, and nothing that was left shown is ever sent'
        : 'the document is set right as the call ends, and nothing that was left shown is ever sent']:
        ({ r }) =>
          expectSettled(r, withWaiting(owed, waits), sentAfter(envs, waits), {
            late,
          }),
    },
  });
  const left = leftOf(shown, withWaiting(owed, waits));
  if (!left.length) return;
  scenario({
    ...rest,
    name: `${name}, and the document keeps what is left shown`,
    run: (mode) => run(mode, { keeps: left }),
    promises: {
      ...promises,
      ...stillWaits('settled'),
      'it is never sent, a scope and an emission raise, and once the document lets go the next call sets it right':
        ({ r }) => expectLeft(r, shown, owed, sentBeside ?? envs, waits),
    },
  });
}

/** `thrown` is the raise that was armed; without one, both would be undefined. */
const expectRaise = (r: Replica, thrown: unknown, nth = 0): void => {
  expect(r.raises.length).toBeGreaterThan(nth);
  expect(thrown).toBe(r.raises[nth]);
};

const EDIT: Doc = { a: 1, box: { x: 1 } };
const BEFORE_THE_NUMBER: readonly (readonly [string, Place])[] = [
  ['the rule for an added record', 'added'],
  ["the caller's floor", 'floor'],
  ['the clock', 'next'],
  ['the fold', 'fold'],
];

/** `a` waits to be told as version 1, `b` as version 2. */
const queueTwo = (r: Replica): void => {
  r.write({ a: 1 });
  r.receive(later(1, { e: 51 }));
  r.write({ b: 2 });
  r.receive(later(2, { e: 52 }));
  expect(told(r, 0)).toEqual([]);
};

describe("rule 5: nobody is told under a scope's conditions", () => {
  for (const { kind, how } of SCOPES) {
    for (const [what, act] of [
      ['writes', (r: Scoped) => r.write({ c: 3 })],
      ['emits', (r: Scoped) => r.emit({ c: 3 })],
    ] as const)
      for (const flushes of [false, true])
        scenario({
          name: `${kind}: a subscriber ${what} as it is told ${flushes ? 'in a flush of the body' : 'at the end'}`,
          modes: BOTH,
          run: (mode) => {
            const r = scoped(mode);
            r.arm('first-subscriber', () => act(r));
            r.open(kind, () => {
              r.write({ a: 1 });
              if (!flushes) return;
              r.sync.flush();
              r.write({ b: 2 });
            });
            return { r };
          },
          promises: {
            "its write goes out plain, and the scope's under the conditions": ({
              r,
            }) =>
              expectSentInTheEnd(r, [
                [1, { a: 1 }, how],
                [2, { c: 3 }, 'plain'],
                ...(flushes ? [[3, { b: 2 }, how] as Sent] : []),
              ]),
          },
          rests: true,
        });

    for (const [call, run, own] of [
      ['a flush', (r: Scoped) => r.sync.flush(), []],
      // "each is a flush and a read", and "every call that tells settles: a flush, ..."
      [
        'a capture of the frontier',
        (r: Scoped) => void r.sync.captureFrontier(),
        [],
      ],
      ['an emission', (r: Scoped) => r.emit({ b: 2 }), [[{ b: 2 }, how]]],
      ['a seed', (r: Scoped) => r.sync.seed(), [['root', 'seed']]],
    ] as const)
      scenario({
        name: `${kind}: ${call} in the body, and a subscriber that writes`,
        modes: BOTH,
        run: (mode) => {
          const r = scoped(mode);
          r.arm('first-subscriber', () => r.write({ c: 3 }));
          let during: Sent[][] = [];
          let behind: boolean | undefined;
          r.open(kind, () => {
            r.write({ a: 1 });
            run(r);
            during = [sent(r, 0), sent(r, 1)];
            behind = r.sync.behind();
          });
          return { r, during, behind };
        },
        promises: {
          "both hear all of it before the body goes on, the subscriber's write too":
            ({ during, behind }) => {
              const envs = [
                [1, { a: 1 }, how],
                ...own.map(([values, h]) => [
                  2,
                  values === 'root' ? { '': { ...PEERS, a: 1 } } : values,
                  h,
                ]),
                // a seed resets the registers, so there is no peer's write left to cite
                [
                  2 + own.length,
                  { c: 3 },
                  call === 'a seed' ? 'unseen' : 'plain',
                ],
              ];
              expect(during).toEqual([envs, envs]);
              expect(behind).toBe(false);
            },
        },
        rests: true,
      });

    scenario({
      name: `${kind}: an override opened in the body, and a subscriber that writes`,
      modes: BOTH,
      run: (mode) => {
        const r = scoped(mode);
        r.arm('first-subscriber', () => r.write({ c: 3 }));
        const during: Sent[][] = [];
        r.open(kind, () => {
          r.write({ a: 1 });
          r.sync.override(() => {
            during.push(sent(r));
            r.write({ b: 2 });
          });
          during.push(sent(r));
          r.write({ d: 4 });
        });
        return { r, during };
      },
      promises: {
        'what is older is told as it opens, its own write as it ends': ({
          during,
        }) => {
          const older: Sent[] = [
            [1, { a: 1 }, how],
            [2, { c: 3 }, 'plain'],
          ];
          expect(during).toEqual([older, [...older, [3, { b: 2 }, 'bump']]]);
        },
        'each write goes out under its own conditions': ({ r }) =>
          expectSentInTheEnd(r, [
            [1, { a: 1 }, how],
            [2, { c: 3 }, 'plain'],
            [3, { b: 2 }, 'bump'],
            [4, { d: 4 }, how],
          ]),
      },
      rests: true,
    });

    scenario({
      name: `${kind}: a receive in the body, and a subscriber that writes`,
      modes: BOTH,
      run: (mode) => {
        const r = scoped(mode);
        r.arm('first-subscriber', () => r.write({ c: 3 }));
        let during: Sent[] = [];
        r.open(kind, () => {
          r.write({ a: 1 });
          r.receive(later(1, { e: 51 }));
          during = sent(r);
          r.write({ b: 2 });
        });
        r.sync.flush();
        return { r, during };
      },
      promises: {
        'with a driver it tells, without one it tells nobody': (
          { during },
          mode,
        ) =>
          expect(during).toEqual(
            mode === 'driver'
              ? [
                  [1, { a: 1 }, how],
                  [2, { c: 3 }, 'plain'],
                ]
              : [],
          ),
        "the subscriber's write goes out plain, and the scope's under the conditions":
          ({ r }, mode) => {
            const byScope = (version: number): Sent => [version, { b: 2 }, how];
            const plain = (version: number): Sent => [
              version,
              { c: 3 },
              'plain',
            ];
            expectSentInTheEnd(r, [
              [1, { a: 1 }, how],
              ...(mode === 'driver'
                ? [plain(2), byScope(3)]
                : [byScope(2), plain(3)]),
            ]);
          },
      },
      rests: true,
    });

    // "inside the body every call that tells settles: ... the end of an emission, of a seed"
    for (const [call, run, own] of [
      ['an emission', (r: Scoped) => r.emit({ b: 2 }), [2, { b: 2 }, how]],
      [
        'a seed',
        (r: Scoped) => r.sync.seed(),
        [2, { '': { ...PEERS, a: 1, e: 51 } }, 'seed'],
      ],
    ] as readonly (readonly [string, (r: Scoped) => void, Sent])[])
      scenario({
        name: `${kind}: ${call} in the body, after a receive that took a write of the body up`,
        modes: BOTH,
        unarmed: true,
        run: (mode) => {
          const r = scoped(mode);
          let during: Sent[][] = [];
          let behind: boolean | undefined;
          r.open(kind, () => {
            r.write({ a: 1 });
            r.receive(later(1, { e: 51 }));
            run(r);
            during = [sent(r, 0), sent(r, 1)];
            behind = r.sync.behind();
          });
          return { r, during, behind };
        },
        promises: {
          'both hear the two writes before the body goes on': ({
            during,
            behind,
          }) => {
            const envs = [[1, { a: 1 }, how], own];
            expect(during).toEqual([envs, envs]);
            expect(behind).toBe(false);
          },
        },
        rests: true,
      });

    // "older writes wait for the tick when a call that writes ends: the store leaves that call's
    // writes to the tick as well"
    scenario({
      name: `${kind}: it ends while a write that a receive of the body took up waits for the tick`,
      modes: EFFECT,
      unarmed: true,
      run: (mode) => {
        const r = scoped(mode);
        r.open(kind, () => {
          r.write({ a: 1 });
          r.receive(later(1, { e: 51 }));
          r.write({ b: 2 });
        });
        return { r };
      },
      promises: {
        'nobody is told as it returns, and both writes wait': ({ r }) => {
          expectSent(r, []);
          expect(r.sync.watermark()['me']).toBe(2);
          expect(r.sync.behind()).toBe(true);
        },
        'the tick tells both, in order, under the conditions': ({ r }) => {
          TestBed.tick();
          expectSent(r, [
            [1, { a: 1 }, how],
            [2, { b: 2 }, how],
          ]);
          expect(r.sync.behind()).toBe(false);
        },
      },
      rests: true,
    });

    scenario({
      name: `${kind}: a subscriber raises on the edit that was pending as it opens`,
      modes: BOTH,
      run: (mode) => {
        const r = scoped(mode);
        r.write({ a: 1 });
        r.raiseAt('first-subscriber');
        let ran = false;
        const threw = thrownBy(() => r.open(kind, () => (ran = true)));
        return { r, threw, ran };
      },
      promises: {
        'the call throws that raise, and the body does not run': ({
          r,
          threw,
          ran,
        }) => {
          expectRaise(r, threw);
          expect(ran).toBe(false);
        },
        'both subscribers hear the edit, as a plain write': ({ r }) =>
          expectSent(r, [[1, { a: 1 }, 'plain']]),
      },
      rests: true,
    });

    scenario({
      name: `${kind}: two writes wait as it opens, and a subscriber raises on the first`,
      modes: EFFECT,
      run: (mode) => {
        const r = scoped(mode);
        queueTwo(r);
        r.raiseAt('second-subscriber');
        let ran = false;
        const threw = thrownBy(() =>
          r.open(kind, () => {
            ran = true;
            r.write({ c: 3 });
          }),
        );
        return { r, threw, ran };
      },
      promises: {
        'the call throws that raise, and the body does not run': ({
          r,
          threw,
          ran,
        }) => {
          expect(ran).toBe(false);
          expectRaise(r, threw);
          expect(r.shown()).toEqual({ ...PEERS, a: 1, b: 2, e: 52 });
        },
        'the second is told by the next flush': ({ r }) => {
          expectSent(r, [[1, { a: 1 }, 'plain']]);
          r.sync.flush();
          expectSent(r, [
            [1, { a: 1 }, 'plain'],
            [2, { b: 2 }, 'plain'],
          ]);
        },
      },
      rests: true,
    });

    /** The first subscriber opens the scope as it is told; the second raises on that write. */
    const opensAsTold = (r: Scoped, body: () => void) => {
      const error = new ArmedRaise('second subscriber raised');
      let ran = false;
      let opening: unknown;
      r.arm('first-subscriber', () => {
        r.arm('second-subscriber', () => {
          throw error;
        });
        opening = thrownBy(() =>
          r.open(kind, () => {
            ran = true;
            body();
          }),
        );
      });
      const threw = thrownBy(() => r.sync.flush());
      return { r, error, opening, threw, ran };
    };
    scenario({
      name: `${kind}: a subscriber opens it while a write waits behind the one it is told of, on which the other raises`,
      meets: 2,
      modes: EFFECT,
      run: (mode) => {
        const r = scoped(mode);
        queueTwo(r);
        return opensAsTold(r, () => r.write({ c: 3 }));
      },
      promises: {
        'it throws that raise, and its body does not run': ({
          opening,
          error,
          ran,
        }) => {
          expect(ran).toBe(false);
          expect(opening).toBe(error);
        },
        'the flush that began the telling throws it too': ({ threw, error }) =>
          expect(threw).toBe(error),
        'the write behind it is told by the next flush': ({ r }) => {
          expectSent(r, [[1, { a: 1 }, 'plain']]);
          r.sync.flush();
          expectSent(r, [
            [1, { a: 1 }, 'plain'],
            [2, { b: 2 }, 'plain'],
          ]);
        },
      },
      rests: true,
    });
    scenario({
      name: `${kind}: a subscriber opens it and flushes in it, and the other raises on the write both are told of`,
      meets: 2,
      modes: BOTH,
      run: (mode) => {
        const r = scoped(mode);
        r.write({ a: 1 });
        const flushes: unknown[] = [];
        const x = opensAsTold(r, () => {
          r.write({ b: 2 });
          flushes.push(thrownBy(() => r.sync.flush()));
        });
        return { ...x, flushes };
      },
      promises: {
        'the flush in the body tells nobody and throws nothing': ({
          r,
          flushes,
        }) => {
          expect(flushes).toEqual([undefined]);
          expectSent(r, [[1, { a: 1 }, 'plain']]);
        },
        "the next flush tells the scope's write": ({ r }) => {
          r.sync.flush();
          expectSent(r, [
            [1, { a: 1 }, 'plain'],
            [2, { b: 2 }, how],
          ]);
        },
      },
      rests: true,
    });

    scenario({
      name: `${kind}: a subscriber raises in a flush of the body, and the other writes`,
      meets: 2,
      modes: BOTH,
      run: (mode) => {
        const r = scoped(mode);
        const error = new ArmedRaise('second subscriber raised');
        r.arm('first-subscriber', () => {
          r.write({ c: 3 });
          r.arm('second-subscriber', () => {
            throw error;
          });
        });
        let flushThrew: unknown;
        let during: unknown;
        const threw = thrownBy(() =>
          r.open(kind, () => {
            r.write({ a: 1 });
            flushThrew = thrownBy(() => r.sync.flush());
            during = [r.sync.watermark()['me'], sent(r, 0), sent(r, 1)];
            r.write({ b: 2 });
          }),
        );
        return { r, error, flushThrew, during, threw };
      },
      promises: {
        'the flush throws the raise, has taken the other write up, and told nobody of it':
          ({ error, flushThrew, during }) => {
            expect(flushThrew).toBe(error);
            const first = [[1, { a: 1 }, how]];
            expect(during).toEqual([2, first, first]);
          },
        'the scope goes on: every write goes out, each under its own conditions':
          ({ r, threw }) => {
            expect(threw).toBeUndefined();
            expectSentInTheEnd(r, [
              [1, { a: 1 }, how],
              [2, { c: 3 }, 'plain'],
              [3, { b: 2 }, how],
            ]);
          },
      },
      rests: true,
    });

    scenario({
      name: `${kind}: a scope opened in the body whose closing take-up raises`,
      modes: BOTH,
      run: (mode) => {
        const r = scoped(mode);
        let inner: unknown;
        const threw = thrownBy(() =>
          r.open(kind, () => {
            r.write({ a: 1 });
            inner = thrownBy(() =>
              r.open(kind, () => {
                r.write({ b: 2 });
                r.raiseAt('next');
              }),
            );
            r.write({ c: 3 });
          }),
        );
        return { r, inner, threw };
      },
      promises: {
        'only the inner one is taken back, and the outer one goes on': ({
          r,
          inner,
          threw,
        }) => {
          expectRaise(r, inner);
          expect(threw).toBeUndefined();
          expect(r.shown()).toEqual({ ...PEERS, a: 1, c: 3 });
          expectSentInTheEnd(r, [
            [1, { a: 1 }, how],
            [2, { c: 3 }, how],
          ]);
        },
      },
      rests: true,
    });
  }

  // a caller that keeps the floors hears of a write as it is told
  scenario({
    name: 'commitScope: a bumped write waits as it opens, and the caller keeps the floors',
    modes: EFFECT,
    unarmed: true,
    run: (mode) => {
      const r = scoped(mode, { callerFloors: true });
      r.write({ b: 2 });
      r.receive(later(1, { e: 51 }));
      r.emit({ a: 1 }, { bump: true });
      const before = sent(r);
      let during: Sent[] = [];
      r.open('commitScope', () => {
        during = sent(r);
        r.write({ a: 11 });
      });
      return { r, before, during };
    },
    promises: {
      'the waiting writes are told before its body runs': ({
        before,
        during,
      }) => {
        expect(before).toEqual([]);
        expect(during).toEqual([
          [1, { b: 2 }, 'plain'],
          [2, { a: 1 }, 'bump'],
        ]);
      },
      'its write goes out at the epoch of the bump, though its frontier is older':
        ({ r }) => {
          r.sync.flush();
          expect(
            r.heard[0].map((env) => env.ops.map((op) => op.epoch)),
          ).toEqual([[0], [1], [1]]);
        },
    },
    rests: true,
  });
});

describe('the bump and the citations of a write of a commit', () => {
  /** Origin and version of the write a citation names. */
  const cited = (r: Replica, { origin, hlc }: Dot): string => {
    const env = [BASE, ...r.heard[0]].find(
      (e) => e.origin === origin && e.hlc.p === hlc.p && e.hlc.l === hlc.l,
    );
    return `${origin}:${env?.version}`;
  };
  /** Whether each envelope is bumped, and the writes it cites. */
  const stamps = (r: Replica) =>
    r.heard[0].map((env) => [
      env.ops.every((op) => op.epoch > 0),
      env.ops.flatMap((op) => op.cites.map((c) => cited(r, c))),
    ]);

  // "a write made in a scope goes out with its bump ... and cites only what its frontier saw"
  scenario({
    name: 'override: a commitScope opened in the body',
    modes: BOTH,
    unarmed: true,
    run: (mode) => {
      const r = scoped(mode);
      r.open('override', () => {
        r.open('commitScope', () => r.write({ a: 1 }));
        r.write({ b: 2 });
      });
      return { r };
    },
    promises: {
      "the commit's write is bumped and does not cite the peer; the write after it is bumped and does":
        ({ r }) => {
          expect(told(r, 0)).toEqual([
            [1, { a: 1 }],
            [2, { b: 2 }],
          ]);
          expect(stamps(r)).toEqual([
            [true, []],
            [true, ['q:1']],
          ]);
        },
    },
    rests: true,
  });

  // "of its own origin: that, and what was written since the scope began"
  scenario({
    name: 'commitScope: two writes of one path with a flush between, after an own write its frontier has not seen',
    modes: BOTH,
    unarmed: true,
    run: (mode) => {
      const r = scoped(mode);
      r.write({ a: 1 });
      r.sync.flush();
      r.open('commitScope', () => {
        r.write({ a: 11 });
        r.sync.flush();
        r.write({ a: 12 });
      });
      return { r };
    },
    promises: {
      'the first cites nothing, and the second cites the first and no other': ({
        r,
      }) => {
        expect(told(r, 0)).toEqual([
          [1, { a: 1 }],
          [2, { a: 11 }],
          [3, { a: 12 }],
        ]);
        expect(stamps(r)).toEqual([
          [false, ['q:1']],
          [false, []],
          [false, ['me:2']],
        ]);
      },
    },
    rests: true,
  });
});

describe('rule 5: a raise that does not stop the scope', () => {
  for (const { kind, how } of SCOPES) {
    scenario({
      name: `${kind}: the clock raises in a flush of the body, on the write of the body`,
      modes: BOTH,
      run: (mode) => {
        const r = scoped(mode);
        let flushThrew: unknown;
        const threw = thrownBy(() =>
          r.open(kind, () => {
            r.write({ a: 1 });
            r.raiseAt('next');
            flushThrew = thrownBy(() => r.sync.flush());
            r.write({ b: 2 });
          }),
        );
        return { r, flushThrew, threw };
      },
      promises: {
        'the flush throws that raise, and the call returns': ({
          r,
          flushThrew,
          threw,
        }) => {
          expectRaise(r, flushThrew);
          expect(threw).toBeUndefined();
        },
        'both writes of the body go out under the conditions': ({ r }) =>
          expectSentInTheEnd(r, [[1, { a: 1, b: 2 }, how]]),
      },
      rests: true,
    });

    scenario({
      name: `${kind}: a watcher raises once a write of a subscriber is taken up in a flush of the body`,
      meets: 2,
      modes: BOTH,
      run: (mode) => {
        const r = scoped(mode);
        r.arm('first-subscriber', () => {
          r.write({ c: 3 });
          r.raiseAt('behind-watcher');
        });
        let flushThrew: unknown;
        const threw = thrownBy(() =>
          r.open(kind, () => {
            r.write({ a: 1 });
            flushThrew = thrownBy(() => r.sync.flush());
            r.write({ b: 2 });
          }),
        );
        return { r, flushThrew, threw };
      },
      promises: {
        'the flush throws that raise, and the call returns': ({
          r,
          flushThrew,
          threw,
        }) => {
          expectRaise(r, flushThrew);
          expect(threw).toBeUndefined();
        },
        'every write goes out, each under its own conditions': ({ r }) =>
          expectSentInTheEnd(r, [
            [1, { a: 1 }, how],
            [2, { c: 3 }, 'plain'],
            [3, { b: 2 }, how],
          ]),
      },
      rests: true,
    });
  }
});

/**
 * The body writes `a` and flushes; told of it, the first subscriber writes `c`, and the clock raises
 * on that write. The scope is stopped there, and `then` is what its body does next.
 */
const stopping = (
  r: Scoped,
  kind: Kind,
  then: (stop: unknown) => void = () => undefined,
) => {
  r.arm('first-subscriber', () => {
    r.write({ c: 3 });
    r.raiseAt('next');
  });
  let flushThrew: unknown;
  const threw = thrownBy(() =>
    r.open(kind, () => {
      r.write({ a: 1 });
      flushThrew = thrownBy(() => r.sync.flush());
      then(flushThrew);
    }),
  );
  return { r, flushThrew, threw };
};
type Stopping = { readonly r: Replica; readonly flushThrew: unknown };
/** Without this nothing about a stopped scope is under test. */
const expectStopped = ({ r, flushThrew }: Stopping): void => {
  expect(r.raises).toHaveLength(1);
  expectRaise(r, flushThrew);
};
const STOPPED_AT: Doc = { ...PEERS, a: 1, c: 3 };

describe('rule 5: the stop', () => {
  for (const { kind, how } of SCOPES) {
    scenario({
      name: `${kind}: the clock raises on what a subscriber wrote in a flush of the body`,
      meets: 2,
      modes: BOTH,
      run: (mode) => {
        const r = scoped(mode);
        return stopping(r, kind, () => r.write({ b: 2 }));
      },
      promises: {
        'the flush throws that raise, and so does the call': (x) => {
          expectStopped(x);
          expectRaise(x.r, x.threw);
        },
        'the document goes back to what it was as the scope stopped': ({ r }) =>
          expect(r.shown()).toEqual(STOPPED_AT),
        "the subscriber's write is still pending and goes out plain; what the body wrote after the stop is never sent":
          ({ r }) => {
            expect(r.sync.behind()).toBe(true);
            expectSentInTheEnd(r, [
              [1, { a: 1 }, how],
              [2, { c: 3 }, 'plain'],
            ]);
          },
      },
      rests: true,
    });

    scenario({
      name: `${kind}: stopped, and its body throws an error of its own`,
      meets: 2,
      modes: BOTH,
      run: (mode) => {
        const r = scoped(mode);
        const own = new Error('of the body');
        return {
          ...stopping(r, kind, () => {
            throw own;
          }),
        };
      },
      promises: {
        'the call throws the raise that stopped it': (x) => {
          expectStopped(x);
          expectRaise(x.r, x.threw);
        },
      },
      rests: true,
    });

    scenario({
      name: `${kind}: a subscriber raises in a flush of the body, and then the clock on what the other wrote`,
      meets: 3,
      modes: BOTH,
      run: (mode) => {
        const r = scoped(mode);
        r.arm('first-subscriber', () => {
          r.write({ c: 3 });
          r.arm('second-subscriber', () => {
            r.raiseAt('next');
            const error = new ArmedRaise('second subscriber raised');
            r.raises.push(error);
            throw error;
          });
        });
        const inside: unknown[] = [];
        const threw = thrownBy(() =>
          r.open(kind, () => {
            r.write({ a: 1 });
            inside.push(thrownBy(() => r.sync.flush()));
            inside.push(thrownBy(() => r.sync.flush()));
          }),
        );
        return { r, inside, threw };
      },
      promises: {
        "the flush and the scope throw the subscriber's, a call refused after it the clock's":
          ({ r, inside, threw }) => {
            expect(r.raises).toHaveLength(2);
            expect(inside).toEqual([r.raises[0], r.raises[1]]);
            expectRaise(r, inside[0]);
            expectRaise(r, inside[1], 1);
            expectRaise(r, threw);
          },
      },
      rests: true,
    });

    scenario({
      name: `${kind}: inside another scope, a subscriber raises in a flush of the body, and then the clock on what the other wrote`,
      meets: 3,
      modes: BOTH,
      run: (mode) => {
        const r = scoped(mode);
        r.arm('first-subscriber', () => {
          r.write({ c: 3 });
          r.arm('second-subscriber', () => {
            r.raiseAt('next');
            const error = new ArmedRaise('second subscriber raised');
            r.raises.push(error);
            throw error;
          });
        });
        let inner: unknown;
        let refused: unknown;
        const threw = thrownBy(() =>
          r.open(kind, () => {
            inner = thrownBy(() =>
              r.open(kind, () => {
                r.write({ a: 1 });
                r.sync.flush();
              }),
            );
            refused = thrownBy(() => r.sync.flush());
          }),
        );
        return { r, inner, refused, threw };
      },
      promises: {
        "both scopes throw the subscriber's, a call refused in the outer one the clock's":
          ({ r, inner, refused, threw }) => {
            expect(r.raises).toHaveLength(2);
            expectRaise(r, inner);
            expectRaise(r, refused, 1);
            expectRaise(r, threw);
          },
      },
      rests: true,
    });

    scenario({
      name: `${kind}: stopped inside another scope, whose body goes on`,
      meets: 2,
      modes: BOTH,
      run: (mode) => {
        const r = scoped(mode);
        let inner: ReturnType<typeof stopping> | undefined;
        let refused: unknown;
        const threw = thrownBy(() =>
          r.open(kind, () => {
            inner = stopping(r, kind, () => r.write({ b: 2 }));
            r.write({ d: 4 });
            refused = thrownBy(() => r.sync.flush());
          }),
        );
        return { r, flushThrew: inner?.flushThrew, inner, refused, threw };
      },
      promises: {
        'the one around it is stopped by the same raise': (x) => {
          expectStopped(x);
          const [stop] = x.r.raises;
          expect(x.inner?.threw).toBe(stop);
          expect(x.refused).toBe(stop);
          expect(x.threw).toBe(stop);
        },
        'what either body wrote after the stop goes back and is never sent': (
          x,
        ) => {
          expectStopped(x);
          expect(x.r.shown()).toEqual(STOPPED_AT);
          expectSentInTheEnd(x.r, [
            [1, { a: 1 }, how],
            [2, { c: 3 }, 'plain'],
          ]);
        },
      },
      rests: true,
    });

    scenario({
      name: `${kind}: a subscriber writes each time it is told, without end`,
      modes: BOTH,
      run: (mode) => {
        const r = scoped(mode);
        let n = 100;
        r.arm('first-subscriber', () => r.write({ c: n++ }), {
          times: Infinity,
        });
        let flushThrew: unknown;
        const threw = thrownBy(() =>
          r.open(kind, () => {
            r.write({ a: 1 });
            flushThrew = thrownBy(() => r.sync.flush());
            r.write({ b: 2 });
          }),
        );
        r.disarm();
        return { r, flushThrew, threw };
      },
      promises: {
        "the flush raises an error of the replica's own, and the call the same":
          ({ flushThrew, threw }) => {
            expectOwnError(flushThrew);
            expect(threw).toBe(flushThrew);
          },
        "every write of the subscriber goes out plain, and the body's after the stop never":
          ({ r }) => {
            r.sync.flush();
            const [first, ...rest] = sent(r);
            expect(first).toEqual([1, { a: 1 }, how]);
            expect(rest.length).toBeGreaterThan(1);
            for (const [, values] of rest)
              expect(Object.keys(values)).toEqual(['c']);
            // its first write supersedes the peer's, which the ones after it need not cite
            expect(
              rest.flatMap((_, i) => r.heard[0][i + 1].ops.map((o) => o.epoch)),
            ).toEqual(rest.map(() => 0));
            expect(rest[0][2]).toBe('plain');
            expect(r.shown()['b']).toBe(PEERS['b']);
          },
      },
      rests: true,
    });

    // after a raise the settling still takes everything up, so nothing is left for the scope to send
    scenario({
      name: `${kind}: a subscriber raises in a flush of the body, and the clock writes as it stamps what the other wrote`,
      meets: 3,
      modes: BOTH,
      run: (mode) => {
        const r = scoped(mode);
        const error = new ArmedRaise('second subscriber raised');
        r.arm('first-subscriber', () => {
          r.write({ c: 3 });
          r.arm('second-subscriber', () => {
            r.arm('next', () => r.write({ d: 4 }));
            throw error;
          });
        });
        let flushThrew: unknown;
        const threw = thrownBy(() =>
          r.open(kind, () => {
            r.write({ a: 1 });
            flushThrew = thrownBy(() => r.sync.flush());
            r.write({ b: 2 });
          }),
        );
        return { r, error, flushThrew, threw };
      },
      promises: {
        'the flush throws that raise, and the call returns': ({
          error,
          flushThrew,
          threw,
        }) => {
          expect(flushThrew).toBe(error);
          expect(threw).toBeUndefined();
        },
        "both writes go out plain, and the body's under the conditions": ({
          r,
        }) =>
          expectSentInTheEnd(r, [
            [1, { a: 1 }, how],
            [2, { c: 3 }, 'plain'],
            [3, { d: 4 }, 'plain'],
            [4, { b: 2 }, how],
          ]),
      },
      rests: true,
    });

    // while the conditions are set aside, a write of asked code is a pending write
    scenario({
      name: `${kind}: the clock writes as it stamps what a subscriber wrote in a flush of the body`,
      meets: 2,
      modes: BOTH,
      run: (mode) => {
        const r = scoped(mode);
        r.arm('first-subscriber', () => {
          r.write({ c: 3 });
          r.arm('next', () => r.write({ d: 4 }));
        });
        const threw = thrownBy(() =>
          r.open(kind, () => {
            r.write({ a: 1 });
            r.sync.flush();
            r.write({ b: 2 });
          }),
        );
        return { r, threw };
      },
      promises: {
        "the clock's write goes out plain, and the scope goes on": ({
          r,
          threw,
        }) => {
          expect(threw).toBeUndefined();
          expectSentInTheEnd(r, [
            [1, { a: 1 }, how],
            [2, { c: 3 }, 'plain'],
            [3, { d: 4 }, 'plain'],
            [4, { b: 2 }, how],
          ]);
        },
      },
      rests: true,
    });
  }
});

/** An own tail of an earlier life. It writes `b`, which the bodies below write too. */
const TAIL = [earlier(3, { b: 70 }), earlier(4, { e: 71 }, 1)];
const restoreTail = (r: Replica): void =>
  r.sync.restore(TAIL, 9, [{ path: ['e'], epoch: 1 }], { p: 9000, l: 0 });

describe('rule 5: a stopped scope refuses every call that writes', () => {
  const WRITING: readonly (readonly [
    string,
    (r: Scoped, more: OpSyncCheckpoint<Doc>, body: () => void) => void,
  ])[] = [
    ['flush', (r) => r.sync.flush()],
    ['emitOps', (r) => r.emit({ d: 4 })],
    ['receive', (r) => r.receive(later(1, { e: 51 }))],
    ['hydrate', (r, more) => r.sync.hydrate(more)],
    ['seed', (r) => r.sync.seed()],
    ['restore', (r) => restoreTail(r)],
    // the write of `a` cited the peer's, so there is something to collect
    ['settle', (r) => r.sync.settle({ q: { p: 10, l: 0 } })],
    // another generation: the floors would go
    ['adopt', (r) => r.sync.adopt('h')],
    ['override', (r, _, body) => r.sync.override(body)],
    ['commitScope', (r, _, body) => r.open('commitScope', body)],
  ];
  for (const [method, call] of WRITING)
    scenario({
      name: `override: stopped, and then ${method}`,
      meets: 2,
      modes: BOTH,
      run: (mode) => {
        const r = scoped(mode);
        const more = checkpoint(BASE, envelope(2, { e: 52 }, { p: 30 }));
        let ran = false;
        let refused: unknown;
        const looks: unknown[] = [];
        const look = (): void => {
          looks.push([state(r), r.sync.snapshot(), sent(r, 0), sent(r, 1)]);
        };
        const stopped = stopping(r, 'override', () => {
          r.write({ b: 2 });
          look();
          refused = thrownBy(() =>
            call(r, more, () => {
              ran = true;
            }),
          );
          look();
        });
        return { ...stopped, refused, looks, ran: () => ran };
      },
      promises: {
        'it throws the raise that stopped the scope': (x) => {
          expectStopped(x);
          expectRaise(x.r, x.refused);
        },
        'it does nothing': (x) => {
          expectStopped(x);
          expect(x.looks[1]).toEqual(x.looks[0]);
          expect(x.ran()).toBe(false);
        },
        'the document goes back, and the call throws the same raise': (x) => {
          expectStopped(x);
          expectRaise(x.r, x.threw);
          expect(x.r.shown()).toEqual(STOPPED_AT);
        },
        'the next writes go out as the next versions, in the same generation': (
          x,
        ) => {
          expectStopped(x);
          expectSentInTheEnd(x.r, [
            [1, { a: 1 }, 'bump'],
            [2, { c: 3 }, 'plain'],
          ]);
          expect(x.r.heard[0].map((env) => env.instance)).toEqual(['g', 'g']);
        },
      },
      rests: true,
    });

  scenario({
    name: 'override: stopped, and its body puts the document back and then emits',
    meets: 2,
    modes: BOTH,
    run: (mode) => {
      const r = scoped(mode);
      let refused: unknown;
      const stopped = stopping(r, 'override', () => {
        r.write({ c: PEERS['c'] });
        refused = thrownBy(() => r.emit({ d: 4 }));
      });
      return { ...stopped, refused };
    },
    promises: {
      'the emission is refused all the same': (x) => {
        expectStopped(x);
        expectRaise(x.r, x.refused);
        expect(x.r.sync.watermark()).toEqual({ q: 1, me: 1 });
      },
      "the subscriber's write is shown again and goes out plain": (x) => {
        expectStopped(x);
        expect(x.r.shown()).toEqual(STOPPED_AT);
        expectSentInTheEnd(x.r, [
          [1, { a: 1 }, 'bump'],
          [2, { c: 3 }, 'plain'],
        ]);
      },
    },
    rests: true,
  });

  const READING: readonly (readonly [
    string,
    (r: Scoped) => unknown,
    (answer: unknown) => void,
  ])[] = [
    [
      'captureFrontier',
      (r) => r.sync.captureFrontier(),
      (answer) => expect(answer).toEqual({ seq: expect.any(Number) }),
    ],
    [
      'snapshot',
      (r) => r.sync.snapshot(),
      // without the write that waits, which is in no register
      (answer) =>
        expect(answer).toMatchObject({
          root: { ...PEERS, a: 1 },
          wm: { q: 1, me: 1 },
        }),
    ],
    [
      'watermark',
      (r) => r.sync.watermark(),
      (answer) => expect(answer).toEqual({ q: 1, me: 1 }),
    ],
    ['behind', (r) => r.sync.behind(), (answer) => expect(answer).toBe(true)],
    [
      'liveAt',
      (r) => r.sync.liveAt(['a']).map((s) => [s.origin, s.value]),
      (answer) => expect(answer).toEqual([['me', 1]]),
    ],
  ];
  for (const [method, read, check] of READING)
    scenario({
      name: `override: stopped, and then ${method}`,
      meets: 2,
      modes: BOTH,
      run: (mode) => {
        const r = scoped(mode);
        let answer: unknown;
        let raised: unknown;
        const looks: unknown[] = [];
        const stopped = stopping(r, 'override', () => {
          r.write({ b: 2 });
          looks.push([state(r), sent(r, 0), sent(r, 1)]);
          raised = thrownBy(() => {
            answer = read(r);
          });
          looks.push([state(r), sent(r, 0), sent(r, 1)]);
        });
        return { ...stopped, answer, raised, looks };
      },
      promises: {
        'it answers and raises nothing': (x) => {
          expectStopped(x);
          expect(x.raised).toBeUndefined();
          check(x.answer);
        },
        'it takes nothing up and tells nobody': (x) => {
          expectStopped(x);
          expect(x.looks[1]).toEqual(x.looks[0]);
        },
      },
      rests: true,
    });

  for (const { kind, how } of SCOPES) {
    scenario({
      name: `${kind}: stopped, and then destroy`,
      meets: 2,
      modes: BOTH,
      run: (mode) => {
        const r = scoped(mode);
        let destroyed: unknown;
        const stopped = stopping(r, kind, () => {
          r.write({ b: 2 });
          destroyed = thrownBy(() => r.sync.destroy());
        });
        return { ...stopped, destroyed };
      },
      promises: {
        'destroy is not refused': (x) => {
          expectStopped(x);
          expect(x.destroyed).toBeUndefined();
          expectEnded(x.r);
        },
        'the document is not set back, and the call throws the raise all the same':
          (x) => {
            expectStopped(x);
            expectRaise(x.r, x.threw);
            expect(x.r.shown()).toEqual({ ...STOPPED_AT, b: 2 });
          },
        'nothing but the first write is told': (x) => {
          expectStopped(x);
          expectSent(x.r, [[1, { a: 1 }, how]]);
        },
      },
    });

    scenario({
      name: `${kind}: destroy in the body, and a write after it`,
      modes: BOTH,
      unarmed: true,
      run: (mode) => {
        const r = scoped(mode);
        const threw = thrownBy(() =>
          r.open(kind, () => {
            r.write({ a: 1 });
            r.sync.flush();
            r.sync.destroy();
            r.write({ b: 2 });
          }),
        );
        return { r, threw };
      },
      promises: {
        'the call returns; that write is shown, in no register and never sent':
          ({ r, threw }) => {
            expect(threw).toBeUndefined();
            expect(r.shown()).toEqual({ ...PEERS, a: 1, b: 2 });
            expect(r.sync.watermark()).toEqual({ q: 1, me: 1 });
            expectSent(r, [[1, { a: 1 }, how]]);
          },
      },
    });
  }
});

describe('rules 5 and 8: a restore is refused whenever a scope is open', () => {
  for (const { kind, how } of SCOPES) {
    scenario({
      name: `${kind}: a restore in the body, which catches what it raises`,
      modes: BOTH,
      unarmed: true,
      run: (mode) => {
        const r = scoped(mode);
        let restored: unknown;
        const looks: unknown[] = [];
        const threw = thrownBy(() =>
          r.open(kind, () => {
            r.write({ a: 1 });
            looks.push(state(r));
            restored = thrownBy(() => restoreTail(r));
            looks.push(state(r));
            r.write({ b: 2 });
          }),
        );
        return { r, restored, looks, threw };
      },
      promises: {
        "it raises an error of the replica's own": ({ restored }) =>
          expectOwnError(restored),
        'it does nothing': ({ looks }) => expect(looks[1]).toEqual(looks[0]),
        // a commit that cited the tail would cite what its frontier never saw
        'the scope goes on: its writes go out under its conditions, below the tail':
          ({ r, threw }) => {
            expect(threw).toBeUndefined();
            expectSentInTheEnd(r, [[1, { a: 1, b: 2 }, how]]);
            if (kind === 'commitScope')
              expect(r.heard[0][0].ops.flatMap((op) => op.cites)).toEqual([]);
          },
      },
      rests: true,
    });

    scenario({
      name: `${kind}: a restore in the body, which lets its raise through`,
      modes: BOTH,
      unarmed: true,
      run: (mode) => {
        const r = scoped(mode);
        const threw = thrownBy(() =>
          r.open(kind, () => {
            r.write({ a: 1 });
            restoreTail(r);
          }),
        );
        return { r, threw };
      },
      promises: {
        'the call throws it, and the body ends as with any raise: its write goes out':
          ({ r, threw }) => {
            expectOwnError(threw);
            expectSentInTheEnd(r, [[1, { a: 1 }, how]]);
          },
      },
      rests: true,
    });

    scenario({
      name: `${kind}: a subscriber makes a restore as it is told in the body`,
      modes: BOTH,
      run: (mode) => {
        const r = scoped(mode);
        r.arm('first-subscriber', () => restoreTail(r));
        let flushThrew: unknown;
        const threw = thrownBy(() =>
          r.open(kind, () => {
            r.write({ a: 1 });
            flushThrew = thrownBy(() => r.sync.flush());
            r.write({ b: 2 });
          }),
        );
        return { r, flushThrew, threw };
      },
      promises: {
        'it is that subscriber that raises: the flush throws it, and the other hears the write':
          ({ r, flushThrew }) => {
            expectOwnError(flushThrew);
            expect(sent(r, 1)[0]).toEqual([1, { a: 1 }, how]);
          },
        'nothing of the tail is taken, and the scope goes on': ({
          r,
          threw,
        }) => {
          expect(threw).toBeUndefined();
          expect(r.shown()).toEqual({ ...PEERS, a: 1, b: 2 });
          expect(r.sync.watermark()).toEqual({ q: 1, me: 2 });
          expectSentInTheEnd(r, [
            [1, { a: 1 }, how],
            [2, { b: 2 }, how],
          ]);
        },
      },
      rests: true,
    });
  }

  scenario({
    name: 'commitScope: a restore between the capture of its frontier and its opening',
    modes: BOTH,
    unarmed: true,
    run: (mode) => {
      const r = replica(mode);
      const frontier = r.sync.captureFrontier();
      restoreTail(r);
      r.sync.commitScope(frontier, () => r.write({ b: 2 }));
      return { r };
    },
    promises: {
      'the tail is taken, and the write goes out above it and does not cite it':
        ({ r }) => {
          expect(r.shown()).toEqual({ ...START(), b: 2, e: 71 });
          expectSent(r, [[10, { b: 2 }, 'unseen']]);
          expect(r.heard[0][0].ops[0].cites).toEqual([]);
        },
    },
  });
});

describe('rule 6: the take-up a scope closes with', () => {
  for (const { kind, how } of SCOPES) {
    for (const [who, place] of BEFORE_THE_NUMBER)
      scenario({
        name: `${kind}: ${who} raises in it`,
        modes: BOTH,
        run: (mode) => {
          const r = scoped(mode, { callerFloors: place === 'floor' });
          const was = state(r);
          const threw = thrownBy(() =>
            r.open(kind, () => {
              r.write(EDIT);
              r.raiseAt(place);
            }),
          );
          return { r, was, threw };
        },
        promises: {
          'the call throws that raise': ({ r, threw }) => expectRaise(r, threw),
          'the document is set back, and nothing is held or pending': ({
            r,
            was,
          }) => {
            expect(state(r)).toEqual(was);
            expect(was.behind).toBe(false);
          },
          'nothing of it is sent, then or later, and the next write is version 1':
            ({ r }) => {
              expectSentInTheEnd(r, []);
              r.write({ b: 2 });
              r.sync.flush();
              expectSent(r, [[1, { b: 2 }, 'plain']]);
            },
        },
        rests: true,
      });

    scenario({
      name: `${kind}: the clock raises in it, after a flush of the body`,
      modes: BOTH,
      run: (mode) => {
        const r = scoped(mode);
        const threw = thrownBy(() =>
          r.open(kind, () => {
            r.write({ a: 1 });
            r.sync.flush();
            r.write({ b: 2 });
            r.raiseAt('next');
          }),
        );
        return { r, threw };
      },
      promises: {
        'the call throws that raise': ({ r, threw }) => expectRaise(r, threw),
        'what the flush took up stays, and the rest goes back': ({ r }) => {
          expect(r.shown()).toEqual({ ...PEERS, a: 1 });
          expect(r.sync.behind()).toBe(false);
          expectSentInTheEnd(r, [[1, { a: 1 }, how]]);
        },
      },
      rests: true,
    });

    scenario({
      name: `${kind}: the body raises, and its take-up does not`,
      modes: BOTH,
      run: (mode) => {
        const r = scoped(mode);
        r.raiseAt('getter');
        const threw = thrownBy(() =>
          r.open(kind, () => {
            r.write({ a: 1 });
            r.reach('getter');
          }),
        );
        return { r, threw };
      },
      promises: {
        'the call told nobody': ({ r }) => expectSent(r, []),
        'the call throws that raise, and the write goes out under the conditions':
          ({ r, threw }) => {
            expectRaise(r, threw);
            expect(r.shown()).toEqual({ ...PEERS, a: 1 });
            expectSentInTheEnd(r, [[1, { a: 1 }, how]]);
          },
      },
      rests: true,
    });

    scenario({
      name: `${kind}: no version is left for it`,
      modes: BOTH,
      unarmed: true,
      run: (mode) => {
        const r = scoped(mode);
        r.sync.restore([], HIGH - 1);
        r.write({ a: 1 });
        r.sync.flush();
        const was = state(r);
        const threw = thrownBy(() => r.open(kind, () => r.write({ b: 2 })));
        return { r, was, threw };
      },
      promises: {
        "the call raises an error of the replica's own": ({ threw }) =>
          expectOwnError(threw),
        'the document is set back, and nothing is held or pending': ({
          r,
          was,
        }) => expect(state(r)).toEqual(was),
        'nothing of it is sent, then or later': ({ r }) =>
          expectSentInTheEnd(r, [[HIGH, { a: 1 }, 'plain']]),
      },
    });
  }

  // the write loses its fold to an epoch the frontier has not seen, so the document is set
  const LOSES = envelope(2, { a: 55 }, { p: 11, epoch: 4 });
  for (const [what, arm, thrown] of [
    [
      'the comparator of the document raises in it',
      (r: Scoped) => r.raiseAt('equal'),
      (r: Scoped, threw: unknown) => expectRaise(r, threw),
    ],
    [
      'the document does not install what it sets',
      (r: Scoped) => r.refuseSets(1),
      (_: Scoped, threw: unknown) => expectOwnError(threw),
    ],
  ] as const)
    scenario({
      name: `commitScope: its write loses its fold, and ${what}`,
      modes: BOTH,
      run: (mode) => {
        const r = scoped(mode);
        r.receive(LOSES);
        const was = state(r);
        const threw = thrownBy(() =>
          r.open('commitScope', () => {
            r.write({ a: 1 });
            arm(r);
          }),
        );
        return { r, was, threw };
      },
      promises: {
        'the call raises': ({ r, threw }) => thrown(r, threw),
        'the document is set back, and nothing is held or pending': ({
          r,
          was,
        }) => expect(state(r)).toEqual(was),
        'nothing of it is sent, then or later': ({ r }) =>
          expectSentInTheEnd(r, []),
      },
      rests: true,
    });
});

describe('rule 1 in a scope: the epochs run out', () => {
  const at = (mode: Mode, epoch: number, flushes: boolean) => {
    const r = scoped(mode);
    r.receive(envelope(2, { a: 55 }, { p: 11, epoch }));
    const was = state(r);
    let flushThrew: unknown;
    const threw = thrownBy(() =>
      r.open('override', () => {
        r.write({ a: 1 });
        if (flushes) flushThrew = thrownBy(() => r.sync.flush());
      }),
    );
    return { r, was, flushThrew, threw };
  };
  for (const flushes of [false, true])
    scenario({
      name: `override: no safe integer above the epoch it cites${flushes ? ', with a flush in the body' : ''}`,
      modes: BOTH,
      unarmed: true,
      run: (mode) => at(mode, HIGH, flushes),
      promises: {
        "the call raises an error of the replica's own": ({
          flushThrew,
          threw,
        }) => {
          if (flushes) expectOwnError(flushThrew);
          expectOwnError(threw);
        },
        'the document is set back, and nothing is held or pending': ({
          r,
          was,
        }) => expect(state(r)).toEqual(was),
        'nothing of it is sent, then or later': ({ r }) =>
          expectSentInTheEnd(r, []),
      },
      rests: true,
    });
  scenario({
    name: 'override: one safe integer is left above the epoch it cites',
    modes: BOTH,
    unarmed: true,
    run: (mode) => at(mode, HIGH - 1, false),
    promises: {
      'the write goes out at it': ({ r, threw }) => {
        expect(threw).toBeUndefined();
        expectSent(r, [[1, { a: 1 }, 'bump']]);
        expect(r.heard[0][0].ops[0].epoch).toBe(HIGH);
      },
    },
    rests: true,
  });
});

describe("rule 6: asked code that writes the document under a scope's conditions", () => {
  for (const { kind, how } of SCOPES) {
    for (const [who, place] of BEFORE_THE_NUMBER)
      for (const flushes of [false, true])
        scenario({
          name: `${kind}: ${who} writes in ${flushes ? 'a flush of the body' : 'the closing take-up'}`,
          modes: BOTH,
          run: (mode) => {
            const r = scoped(mode, { callerFloors: place === 'floor' });
            const was = state(r);
            let flushThrew: unknown;
            const threw = thrownBy(() =>
              r.open(kind, () => {
                r.write(EDIT);
                r.arm(place, () => r.write({ d: 4 }));
                if (!flushes) return;
                flushThrew = thrownBy(() => r.sync.flush());
                r.write({ b: 2 });
              }),
            );
            return { r, was, flushThrew, threw };
          },
          promises: {
            [flushes
              ? "the flush raises an error of the replica's own, and the scope is stopped: the call throws the same"
              : "the call raises an error of the replica's own"]: ({
              flushThrew,
              threw,
            }) => {
              expectOwnError(threw);
              if (flushes) expect(flushThrew).toBe(threw);
            },
            'the document is set back, with what the asked code wrote, and nothing is held or pending':
              ({ r, was }) => expect(state(r)).toEqual(was),
            'nothing of it is sent, then or later': ({ r }) =>
              expectSentInTheEnd(r, []),
          },
          rests: true,
        });

    scenario({
      name: `${kind}: the clock writes in the closing take-up, and then raises`,
      modes: BOTH,
      run: (mode) => {
        const r = scoped(mode);
        const was = state(r);
        const error = new ArmedRaise('next raised');
        const threw = thrownBy(() =>
          r.open(kind, () => {
            r.write({ a: 1 });
            r.arm('next', () => {
              r.write({ d: 4 });
              throw error;
            });
          }),
        );
        return { r, was, error, threw };
      },
      promises: {
        'the call throws that raise': ({ error, threw }) =>
          expect(threw).toBe(error),
        'the document is set back, with what the clock wrote, and nothing of it is sent':
          ({ r, was }) => {
            expect(state(r)).toEqual(was);
            expectSentInTheEnd(r, []);
          },
      },
      rests: true,
    });

    for (const [who, place] of [
      ['the clock', 'next'],
      ['the fold', 'fold'],
    ] as const)
      scenario({
        name: `${kind}: ${who} writes in an emission of the body`,
        modes: BOTH,
        run: (mode) => {
          const r = scoped(mode);
          const was = state(r);
          let emitThrew: unknown;
          const threw = thrownBy(() =>
            r.open(kind, () => {
              r.arm(place, () => r.write({ d: 4 }));
              emitThrew = thrownBy(() => r.emit({ a: 1 }));
              r.write({ b: 2 });
            }),
          );
          return { r, was, emitThrew, threw };
        },
        promises: {
          "the emission raises an error of the replica's own, and the scope is stopped: the call throws the same":
            ({ emitThrew, threw }) => {
              expectOwnError(threw);
              expect(emitThrew).toBe(threw);
            },
          'the document is set back, and nothing of it is sent': ({
            r,
            was,
          }) => {
            expect(state(r)).toEqual(was);
            expectSentInTheEnd(r, []);
          },
        },
        rests: true,
      });

    // once the write is taken up it stands, and only what the watcher wrote goes back
    scenario({
      name: `${kind}: a watcher writes once the closing take-up has its write`,
      modes: BOTH,
      run: (mode) => {
        const r = scoped(mode);
        const threw = thrownBy(() =>
          r.open(kind, () => {
            r.write({ a: 1 });
            r.arm('behind-watcher', () => r.write({ d: 4 }));
          }),
        );
        return { r, threw };
      },
      promises: {
        "the call raises an error of the replica's own": ({ threw }) =>
          expectOwnError(threw),
        "only the watcher's write goes back, and the scope's goes out": ({
          r,
        }) => {
          expect(r.shown()).toEqual({ ...PEERS, a: 1 });
          expectSentInTheEnd(r, [[1, { a: 1 }, how]]);
        },
      },
      rests: true,
    });
    for (const [call, place, run] of [
      ['a flush', 'behind-watcher', (r: Scoped) => r.sync.flush()],
      ['an emission', 'document-watcher', (r: Scoped) => r.emit({ a: 1 })],
    ] as const)
      scenario({
        name: `${kind}: a watcher writes once ${call} of the body has its write`,
        modes: BOTH,
        run: (mode) => {
          const r = scoped(mode);
          let raised: unknown;
          const threw = thrownBy(() =>
            r.open(kind, () => {
              if (call === 'a flush') r.write({ a: 1 });
              r.arm(place, () => r.write({ d: 4 }));
              raised = thrownBy(() => run(r));
              r.write({ b: 2 });
            }),
          );
          return { r, raised, threw };
        },
        promises: {
          "it raises an error of the replica's own, and the scope is not stopped":
            ({ raised, threw }) => {
              expectOwnError(raised);
              expect(threw).toBeUndefined();
            },
          "only the watcher's write goes back, and the scope's go out": ({
            r,
          }) => {
            expect(r.shown()).toEqual({ ...PEERS, a: 1, b: 2 });
            expectSentInTheEnd(r, [
              [1, { a: 1 }, how],
              [2, { b: 2 }, how],
            ]);
          },
        },
        rests: true,
      });
  }

  // every call that opens by taking the body's write up runs a take-up of the body
  const OPENING: readonly (readonly [
    string,
    (r: Scoped, more: OpSyncCheckpoint<Doc>, body: () => void) => void,
  ])[] = [
    ['emitOps', (r) => r.emit({ c: 3 })],
    ['receive', (r) => r.receive(later(1, { e: 51 }))],
    ['hydrate', (r, more) => r.sync.hydrate(more)],
    ['seed', (r) => r.sync.seed()],
    ['override', (r, _, body) => r.sync.override(body)],
    ['commitScope', (r, _, body) => r.open('commitScope', body)],
    ['captureFrontier', (r) => void r.sync.captureFrontier()],
    ['snapshot', (r) => void r.sync.snapshot()],
  ];
  for (const [method, call] of OPENING)
    scenario({
      name: `override: the clock writes as ${method} takes up what the body wrote`,
      modes: BOTH,
      run: (mode) => {
        const r = scoped(mode);
        const more = checkpoint(BASE, envelope(2, { e: 52 }, { p: 30 }));
        const was = state(r);
        let ran = false;
        let raised: unknown;
        const threw = thrownBy(() =>
          r.open('override', () => {
            r.write({ a: 1 });
            r.arm('next', () => r.write({ d: 4 }));
            raised = thrownBy(() =>
              call(r, more, () => {
                ran = true;
              }),
            );
            r.write({ b: 2 });
          }),
        );
        return { r, was, raised, threw, ran: () => ran };
      },
      promises: {
        "it raises an error of the replica's own and does nothing, and the scope is stopped: the call throws the same":
          ({ raised, threw, ran }) => {
            expectOwnError(threw);
            expect(raised).toBe(threw);
            expect(ran()).toBe(false);
          },
        'the document is set back, and nothing of it is sent': ({ r, was }) => {
          expect(state(r)).toEqual(was);
          expectSentInTheEnd(r, []);
        },
      },
      rests: true,
    });
});

describe('rule 6: asked code that writes the document during a receive or a seed of the body', () => {
  for (const { kind, how } of SCOPES) {
    // seen before the registers have it, the call did not happen; by a watcher, it stands
    for (const [who, place, stands] of [
      ['the clock', 'observe', false],
      ['the fold', 'fold', false],
      ['a watcher of the document', 'document-watcher', true],
    ] as const)
      scenario({
        name: `${kind}: ${who} writes during a receive of the body`,
        modes: BOTH,
        run: (mode) => {
          const r = scoped(mode);
          let raised: unknown;
          const threw = thrownBy(() =>
            r.open(kind, () => {
              r.write({ b: 2 });
              r.sync.flush();
              r.arm(place, () => r.write({ d: 4 }));
              raised = thrownBy(() => r.receive(later(1, { a: 50 })));
              r.write({ c: 3 });
            }),
          );
          return { r, raised, threw };
        },
        promises: {
          "the receive raises an error of the replica's own, and the scope is not stopped":
            ({ raised, threw }) => {
              expectOwnError(raised);
              expect(threw).toBeUndefined();
            },
          [stands ? 'the receive stands' : 'the receive did not happen']: ({
            r,
          }) => {
            expect(r.sync.watermark()['x']).toBe(stands ? 1 : undefined);
            expect(r.shown()['a']).toBe(stands ? 50 : PEERS['a']);
          },
          "only the asked code's write goes back, and the scope's go out": ({
            r,
          }) => {
            expect(r.shown()).toMatchObject({ b: 2, c: 3, d: PEERS['d'] });
            expectSentInTheEnd(r, [
              [1, { b: 2 }, how],
              [2, { c: 3 }, how],
            ]);
          },
        },
        rests: true,
      });

    for (const [who, place, stands] of [
      ['the clock', 'next', false],
      ['the fold of the root', 'root-fold', false],
      ['a watcher of `behind`', 'behind-watcher', true],
    ] as const)
      scenario({
        name: `${kind}: ${who} writes during a seed of the body`,
        modes: BOTH,
        run: (mode) => {
          const r = scoped(mode);
          let raised: unknown;
          let looks: unknown[] = [];
          const threw = thrownBy(() =>
            r.open(kind, () => {
              r.write({ b: 2 });
              r.sync.flush();
              const was = state(r);
              r.arm(place, () => r.write({ d: 4 }));
              raised = thrownBy(() => r.sync.seed());
              looks = [state(r), was];
              r.write({ c: 3 });
            }),
          );
          return { r, raised, looks, threw };
        },
        promises: {
          "the seed raises an error of the replica's own, and the scope is not stopped":
            ({ raised, threw }) => {
              expectOwnError(raised);
              expect(threw).toBeUndefined();
            },
          [stands ? 'the seed stands' : 'the seed did not happen']: ({
            r,
            looks,
          }) => {
            if (!stands) {
              expect(looks[0]).toEqual(looks[1]);
              return;
            }
            r.disarm();
            r.sync.flush();
            expect(sent(r)[1]).toEqual([2, { '': { ...PEERS, b: 2 } }, 'seed']);
          },
          "only the asked code's write goes back, and the scope's go out": ({
            r,
          }) => {
            expect(r.shown()).toEqual({ ...PEERS, b: 2, c: 3 });
            r.disarm();
            r.sync.flush();
            expect(sent(r).filter(([, , h]) => h !== 'seed')).toEqual([
              [1, { b: 2 }, how],
              [stands ? 3 : 2, { c: 3 }, how],
            ]);
          },
        },
        rests: true,
      });
  }
});

/** `of`, whose `key` is read through a getter that is asked code. */
const readingAsks = <X extends object>(r: Replica, of: X, key: keyof X): X =>
  Object.defineProperty({ ...of }, key, {
    enumerable: true,
    get: () => {
      r.reach('getter');
      return of[key];
    },
  });

describe('rules 5 and 6: a set back that is refused', () => {
  /** The next set back is refused, and what is shown answers `c` by a getter, which would raise. */
  const withGetter = (r: Scoped): void => {
    r.source.update((d) => readingAsks(r, d, 'c'));
    r.raiseAt('getter');
    r.refuseSets(1);
  };
  /** The next set back is refused, in one of three ways. */
  const REFUSALS: readonly (readonly [string, (r: Scoped) => void])[] = [
    ['is called equal', (r) => r.refuseSets(1)],
    ['raises in the comparator', (r) => r.raiseAt('equal')],
    ['is called equal over an object with a getter', withGetter],
  ];
  for (const { kind, how } of SCOPES)
    for (const [way, refuse] of REFUSALS) {
      leaves({
        name: `${kind}: the clock writes in the closing take-up, and the set back ${way}`,
        meets: 2,
        modes: BOTH,
        run: (mode, opt) => {
          const r = scoped(mode, opt);
          const threw = thrownBy(() =>
            r.open(kind, () => {
              r.write({ a: 1 });
              r.arm('next', () => {
                r.write({ d: 4 });
                refuse(r);
              });
            }),
          );
          return { r, threw };
        },
        promises: {
          "the call raises an error of the replica's own": ({ threw }) =>
            expectOwnError(threw),
          'its text says the replica tried to set the document back, and not that any write went back':
            ({ threw }) => {
              const { message } = threw as Error;
              expect(message).toContain('Nothing of it was taken');
              expect(message).toContain(
                'tried to set the document back to what it showed before',
              );
              expect(message).not.toMatch(/goes back|went back|go back/);
            },
        },
        shown: { ...PEERS, a: 1, d: 4 },
        owed: PEERS,
      });

      // the clock left the values of the baseline in a new object: the document is not set, but for
      // one that answers by a getter
      const isSet = refuse === withGetter;
      scenario({
        name: `${kind}: the clock undoes the body's write in the closing take-up, and ${isSet ? 'the' : 'no set back is made where one'} ${isSet ? `set back ${way}` : `${way}`}`,
        meets: isSet ? 2 : 1,
        modes: BOTH,
        run: (mode) => {
          const r = scoped(mode);
          const threw = thrownBy(() =>
            r.open(kind, () => {
              r.write({ a: 1 });
              r.arm('next', () => {
                r.write({ a: PEERS['a'] });
                refuse(r);
              });
            }),
          );
          if (!isSet) expect(r.met()).toBe(1);
          r.disarm();
          r.takesSets();
          return { r, threw };
        },
        promises: {
          "the call raises an error of the replica's own": ({ threw }) =>
            expectOwnError(threw),
          'the document shows the old values, nothing is pending, and nothing is sent':
            ({ r }) => expectSettled(r, PEERS),
        },
        rests: true,
      });

      leaves({
        name: `${kind}: the clock writes in a flush of the body, and the set back ${way}`,
        meets: 2,
        modes: BOTH,
        run: (mode, opt) => {
          const r = scoped(mode, opt);
          let flushThrew: unknown;
          const threw = thrownBy(() =>
            r.open(kind, () => {
              r.write({ a: 1 });
              r.arm('next', () => {
                r.write({ d: 4 });
                refuse(r);
              });
              flushThrew = thrownBy(() => r.sync.flush());
              r.write({ b: 2 });
            }),
          );
          return { r, flushThrew, threw };
        },
        promises: {
          "the flush raises an error of the replica's own, and the scope is stopped: the call throws the same":
            ({ flushThrew, threw }) => {
              expectOwnError(threw);
              expect(flushThrew).toBe(threw);
            },
        },
        shown: { ...PEERS, a: 1, d: 4 },
        owed: PEERS,
      });

      leaves({
        name: `${kind}: stopped, and the set back at its end ${way}`,
        meets: 3,
        modes: BOTH,
        run: (mode, opt) => {
          const r = scoped(mode, opt);
          return stopping(r, kind, () => {
            r.write({ b: 2 });
            refuse(r);
          });
        },
        promises: {
          'the call throws the raise that stopped it': ({
            r,
            flushThrew,
            threw,
          }) => {
            expectRaise(r, flushThrew);
            expectRaise(r, threw);
          },
        },
        shown: { ...STOPPED_AT, b: 2 },
        sent: [[1, { a: 1 }, how]],
        waits: { c: 3 },
        owed: { ...PEERS, a: 1 },
      });

      // "a scope around it is stopped in turn, by the same raise": "at the document as it is then",
      // with what the refused set back left shown
      leaves({
        name: `${kind}: stopped inside another scope, and the set back at its end ${way}`,
        meets: 3,
        modes: BOTH,
        run: (mode, opt) => {
          const r = scoped(mode, opt);
          let inner: ReturnType<typeof stopping> | undefined;
          const threw = thrownBy(() =>
            r.open(kind, () => {
              inner = stopping(r, kind, () => {
                r.write({ b: 2 });
                refuse(r);
              });
              r.write({ d: 4 });
            }),
          );
          return { r, inner, threw };
        },
        promises: {
          'both calls throw the raise that stopped the inner one': ({
            r,
            inner,
            threw,
          }) => {
            expectRaise(r, inner?.flushThrew);
            expectRaise(r, inner?.threw);
            expectRaise(r, threw);
          },
        },
        shown: { ...STOPPED_AT, b: 2 },
        sent: [[1, { a: 1 }, how]],
        waits: { c: 3 },
        owed: { ...PEERS, a: 1 },
      });

      // "when it was the take-up a scope closes with, the scope around it is stopped"
      leaves({
        name: `${kind}: the clock writes in the closing take-up of a scope opened in the body, and the set back ${way}`,
        meets: 2,
        modes: BOTH,
        run: (mode, opt) => {
          const r = scoped(mode, opt);
          let inner: unknown;
          const threw = thrownBy(() =>
            r.open(kind, () => {
              inner = thrownBy(() =>
                r.open(kind, () => {
                  r.write({ a: 1 });
                  r.arm('next', () => {
                    r.write({ d: 4 });
                    refuse(r);
                  });
                }),
              );
              r.write({ b: 2 });
            }),
          );
          return { r, inner, threw };
        },
        promises: {
          "the inner call raises an error of the replica's own, and the scope around it is stopped: its call throws the same":
            ({ inner, threw }) => {
              expectOwnError(inner);
              expect(threw).toBe(inner);
            },
        },
        shown: { ...PEERS, a: 1, d: 4 },
        owed: PEERS,
      });

      // "and the scope is stopped, whether or not anything waits"
      for (const [what, arm, call, after] of [
        [
          'the clock writes in a receive of the body',
          'observe',
          (r: Scoped) => r.receive(later(1, { e: 51 })),
          PEERS['e'],
        ],
        [
          'a watcher writes in a receive of the body',
          'document-watcher',
          (r: Scoped) => r.receive(later(1, { e: 51 })),
          51,
        ],
        [
          'a getter writes as a receive of the body reads its envelope',
          'getter',
          (r: Scoped) =>
            r.receive(readingAsks(r, later(1, { e: 51 }), 'origin')),
          PEERS['e'],
        ],
      ] as const)
        leaves({
          name: `${kind}: ${what}, and the set back ${way}`,
          meets: 2,
          modes: BOTH,
          run: (mode, opt) => {
            const r = scoped(mode, opt);
            let raised: unknown;
            const threw = thrownBy(() =>
              r.open(kind, () => {
                r.write({ b: 2 });
                r.sync.flush();
                r.arm(arm, () => {
                  r.write({ d: 4 });
                  refuse(r);
                });
                raised = thrownBy(() => call(r));
                r.write({ c: 3 });
              }),
            );
            return { r, raised, threw };
          },
          promises: {
            "the receive raises an error of the replica's own, and the scope is stopped: the call throws the same":
              ({ raised, threw }) => {
                expectOwnError(threw);
                expect(raised).toBe(threw);
              },
          },
          shown: { ...PEERS, b: 2, d: 4, e: after },
          sent: [[1, { b: 2 }, how]],
          owed: { ...PEERS, b: 2, e: after },
        });

      // the body's write is not taken up yet, and what is shown is not the baseline. The same values
      // in another object are what was asked for, so nothing is left; not so where one is a getter
      for (const [what, values] of [
        ['another value', { d: 4 }],
        ['the values that were there', {}],
      ] as readonly (readonly [string, Doc])[]) {
        const name = `${kind}: a getter writes ${what} as a receive reads its envelope, with a write of the body pending, and the set back ${way}`;
        const run = (mode: Mode, opt: Options) => {
          const r = scoped(mode, opt);
          let raised: unknown;
          const threw = thrownBy(() =>
            r.open(kind, () => {
              r.write({ b: 2 });
              r.arm('getter', () => {
                r.write(values);
                refuse(r);
              });
              raised = thrownBy(() =>
                r.receive(readingAsks(r, later(1, { e: 51 }), 'origin')),
              );
              r.disarm();
              r.takesSets();
              r.write({ a: 1 });
            }),
          );
          return { r, raised, threw };
        };
        if (!Object.keys(values).length && refuse !== withGetter)
          scenario({
            name,
            modes: BOTH,
            run: (mode) => run(mode, {}),
            promises: {
              "the receive raises an error of the replica's own, and the scope goes on":
                ({ raised, threw }) => {
                  expectOwnError(raised);
                  expect(threw).toBeUndefined();
                },
              'both writes of the body go out as one': ({ r }) =>
                expectSettled(r, { ...PEERS, b: 2, a: 1 }, [
                  [1, { b: 2, a: 1 }, how],
                ]),
            },
          });
        else
          leaves({
            name,
            meets: 2,
            modes: BOTH,
            run,
            promises: {
              "the receive raises an error of the replica's own, and the scope is stopped: the call throws the same":
                ({ raised, threw }) => {
                  expectOwnError(threw);
                  expect(raised).toBe(threw);
                },
            },
            shown: { ...PEERS, b: 2, ...values },
            owed: PEERS,
          });
      }
    }

  for (const { kind, how } of SCOPES) {
    leaves({
      name: `${kind}: a value of the body raises when the closing take-up reads it, and the set back is refused`,
      meets: 2,
      modes: BOTH,
      run: (mode, opt) => {
        const r = scoped(mode, opt);
        const threw = thrownBy(() =>
          r.open(kind, () => {
            r.source.update((d) => readingAsks(r, { ...d, a: 1 }, 'a'));
            r.raiseAt('getter', { times: Infinity });
            r.refuseSets(1);
          }),
        );
        r.disarm();
        return { r, threw };
      },
      promises: {
        'the call throws the first raise': ({ r, threw }) => {
          expectRaise(r, threw);
        },
      },
      shown: { ...PEERS, a: 1 },
      owed: PEERS,
    });

    // the set back itself is taken, and a watcher writes on top of it
    leaves({
      name: `${kind}: a getter writes as a receive of the body reads its envelope, and a watcher as the document is set back`,
      meets: 2,
      modes: BOTH,
      run: (mode, opt) => {
        const r = scoped(mode, opt);
        let raised: unknown;
        const threw = thrownBy(() =>
          r.open(kind, () => {
            r.write({ b: 2 });
            r.sync.flush();
            r.arm('getter', () => {
              r.write({ d: 4 });
              r.arm('document-watcher', () => r.write({ e: 90 }));
            });
            raised = thrownBy(() =>
              r.receive(readingAsks(r, later(1, { e: 51 }), 'origin')),
            );
            r.write({ c: 3 });
          }),
        );
        return { r, raised, threw };
      },
      promises: {
        "the receive raises an error of the replica's own, and the scope is stopped: the call throws the same":
          ({ raised, threw }) => {
            expectOwnError(threw);
            expect(raised).toBe(threw);
          },
      },
      shown: { ...PEERS, b: 2, e: 90 },
      sent: [[1, { b: 2 }, how]],
      owed: { ...PEERS, b: 2 },
    });
  }
});

// the document does not show what it was set back to: its comparator refused, or asked code wrote it
// as it was set or as the baseline moved. A watcher that puts the same values there is no such code
describe('rules 5 and 6: a set back that does not hold', () => {
  type Ending = { readonly raised?: unknown; readonly threw: unknown };
  type Caller = {
    readonly name: string;
    /** What the body wrote and the replica has not taken up as the document is set back. */
    readonly body: Doc;
    /** What asked code writes first, beside it. */
    readonly asked: Doc;
    /** The values the document is set back to, and those the registers hold. */
    readonly to: Doc;
    readonly base: Doc;
    /** Only what asked code wrote was to go: the scope is not stopped when the set back holds. */
    readonly goesOn?: true;
    /** What a subscriber wrote, and waits as the scope stops. */
    readonly waits?: Doc;
    /** What the scope sent before. */
    readonly sent?: Doc;
    /** The set back is the one a stopped scope ends with, and what stopped it was armed. */
    readonly stoppedBy?: 'a raise' | 'a write';
    readonly run: (r: Scoped, kind: Kind, act: () => void) => Ending;
  };
  /** The body goes on after the call that raised, so what it writes then goes back. */
  const caught = (r: Scoped, call: () => void): unknown => {
    const raised = thrownBy(call);
    r.write({ b: 2 });
    return raised;
  };
  const CALLERS: readonly Caller[] = [
    {
      name: 'the clock in the closing take-up',
      body: { a: 1 },
      asked: { d: 4 },
      to: PEERS,
      base: PEERS,
      run: (r, kind, act) => ({
        threw: thrownBy(() =>
          r.open(kind, () => {
            r.write({ a: 1 });
            r.arm('next', act);
          }),
        ),
      }),
    },
    {
      name: 'the clock in a flush of the body',
      body: { a: 1 },
      asked: { d: 4 },
      to: PEERS,
      base: PEERS,
      run: (r, kind, act) => {
        let raised: unknown;
        const threw = thrownBy(() =>
          r.open(kind, () => {
            r.write({ a: 1 });
            r.arm('next', act);
            raised = caught(r, () => r.sync.flush());
          }),
        );
        return { raised, threw };
      },
    },
    {
      name: 'a getter of an envelope the body hands over',
      body: { a: 1 },
      asked: { d: 4 },
      to: { ...PEERS, a: 1 },
      base: PEERS,
      goesOn: true,
      run: (r, kind, act) => {
        let raised: unknown;
        const env = readingAsks(r, later(1, { e: 51 }), 'origin');
        const threw = thrownBy(() =>
          r.open(kind, () => {
            r.write({ a: 1 });
            r.arm('getter', act);
            raised = caught(r, () => r.receive(env));
          }),
        );
        return { raised, threw };
      },
    },
    {
      name: 'the end of a stopped scope',
      body: { b: 2 },
      asked: {},
      to: STOPPED_AT,
      base: { ...PEERS, a: 1 },
      waits: { c: 3 },
      sent: { a: 1 },
      stoppedBy: 'a raise',
      run: (r, kind, act) => {
        const { flushThrew: raised, threw } = stopping(r, kind, () => {
          r.write({ b: 2 });
          act();
        });
        return { raised, threw };
      },
    },
    {
      name: 'the end of a scope that a refused set back stopped',
      body: { b: 2 },
      asked: {},
      to: { ...PEERS, a: 1, d: 4 },
      base: PEERS,
      stoppedBy: 'a write',
      run: (r, kind, act) => {
        let raised: unknown;
        const threw = thrownBy(() =>
          r.open(kind, () => {
            r.write({ a: 1 });
            r.arm('next', () => {
              r.write({ d: 4 });
              r.refuseSets(1);
            });
            raised = caught(r, () => r.sync.flush());
            act();
          }),
        );
        return { raised, threw };
      },
    },
  ];

  type Way = {
    readonly name: string;
    readonly act: (r: Scoped, from: Caller, baseline: Doc) => void;
    /** What the document shows after the set back. */
    readonly shown: (from: Caller) => Doc;
    readonly meets: number;
    /** It shows the values that were asked for, so the set back held. */
    readonly holds?: (from: Caller) => boolean;
  };
  const E: Doc = { e: 90 };
  /** The values of `to` in a document of its own, and `act` would run as `e` is read. */
  const comparing = (r: Scoped, to: Doc, act: () => void): void => {
    r.source.set(readingAsks(r, { ...to }, 'e'));
    r.arm('getter', act);
    r.refuseSets(1);
  };
  const WAYS: readonly Way[] = [
    {
      name: 'a watcher writes on top of what it shows',
      act: (r, { asked }) => {
        r.write(asked);
        r.arm('document-watcher', () => r.write(E));
      },
      shown: ({ to }) => ({ ...to, ...E }),
      meets: 1,
    },
    {
      name: 'a watcher writes the same values in a new object',
      act: (r, { asked }) => {
        r.write(asked);
        r.arm('document-watcher', () => r.write({}));
      },
      shown: ({ to }) => to,
      meets: 1,
      holds: () => true,
    },
    {
      name: 'a watcher puts back a document it kept, with a write of its own',
      act: (r, { asked }) => {
        r.write(asked);
        const kept = r.shown();
        r.arm('document-watcher', () => r.source.set({ ...kept, ...E }));
      },
      shown: ({ to, body, asked }) => ({ ...to, ...body, ...asked, ...E }),
      meets: 1,
    },
    {
      name: 'a watcher puts back the document of the baseline',
      act: (r, { asked }, baseline) => {
        r.write(asked);
        r.arm('document-watcher', () => r.source.set(baseline));
      },
      shown: ({ base }) => base,
      meets: 1,
      holds: ({ to, base }) => to === base,
    },
    {
      name: 'the comparator writes, and calls the two equal',
      act: (r, { asked }) => {
        r.write(asked);
        r.arm('equal', () => {
          r.write(E);
          r.refuseSets(1);
        });
      },
      shown: ({ to, body, asked }) => ({ ...to, ...body, ...asked, ...E }),
      meets: 2,
    },
    // values that are read by a getter are not taken for the same ones, and are not read
    {
      name: 'it is refused over the same values with a getter, which would write',
      act: (r, { to }) => comparing(r, to, () => r.write(E)),
      shown: ({ to }) => to,
      meets: 1,
    },
    {
      name: 'it is refused over other values with a getter, which would put back the document of the baseline',
      act: (r, { to }, baseline) =>
        comparing(r, { ...to, d: 4 }, () => r.source.set(baseline)),
      shown: ({ to }) => ({ ...to, d: 4 }),
      meets: 1,
    },
  ];

  for (const { kind, how } of SCOPES)
    for (const from of CALLERS)
      for (const way of WAYS) {
        const { stoppedBy } = from;
        const meets = (stoppedBy ? 2 : 1) + way.meets;
        const isHeld = way.holds?.(from) ?? false;
        const isStopped = !(isHeld && from.goesOn);
        const envs: Sent[] = from.sent ? [[1, from.sent, how]] : [];
        const after = way.shown(from);
        // the body wrote `b` after the call that raised
        if (!isStopped) envs.push([1, { ...from.body, b: 2 }, how]);
        const owed: Doc = { ...PEERS, ...valuesOf(envs) };
        const shown = isStopped ? after : owed;
        const runs = (r: Scoped): Ending => {
          const before = untracked(r.source);
          return from.run(r, kind, () =>
            way.act(
              r,
              from,
              // in a stopped scope it takes nothing up first
              stoppedBy ? (r.sync.snapshot().root as Doc) : before,
            ),
          );
        };
        const expectThrown = (r: Replica, { raised, threw }: Ending): void => {
          if (stoppedBy === 'a raise') expectRaise(r, threw);
          else expectOwnError(isStopped ? threw : raised);
          if (!isStopped) expect(threw).toBeUndefined();
          else if (from !== CALLERS[0]) expect(raised).toBe(threw);
        };
        leaves({
          name: `${kind}: ${from.name}, and ${way.name}`,
          meets,
          modes: BOTH,
          run: (mode, opt) => {
            const r = scoped(mode, opt);
            return { r, ...runs(r) };
          },
          promises: {
            [isStopped
              ? 'the call throws, and what a call of its body threw is the same'
              : 'the call of its body throws, and the scope goes on']: (x) =>
              expectThrown(x.r, x),
          },
          shown,
          sent: envs,
          waits: from.waits,
          owed,
        });

        // where the set back held and no scope was stopped before it, the outer body goes on
        const goesOn = isHeld && (from === CALLERS[0] || !isStopped);
        const outerEnvs: readonly Sent[] = goesOn
          ? [...envs, [envs.length + 1, { c: 33 }, how]]
          : envs;
        const more = goesOn ? { c: 33 } : {};
        leaves({
          name: `${kind}: ${from.name} of a scope opened in the body, and ${way.name}`,
          meets,
          modes: BOTH,
          run: (mode, opt) => {
            const r = scoped(mode, opt);
            let inner: Ending | undefined;
            const outer = thrownBy(() =>
              r.open(kind, () => {
                inner = runs(r);
                r.write({ c: 33 });
              }),
            );
            return { r, inner: inner as unknown as Ending, outer };
          },
          promises: {
            [goesOn
              ? 'a call of the inner scope throws, and the scope around it goes on'
              : 'the inner call throws, and the scope around it is stopped: its call throws the same']:
              ({ r, inner, outer }) => {
                expectThrown(r, inner);
                expect(outer).toBe(goesOn ? undefined : inner.threw);
              },
          },
          shown: { ...shown, ...more },
          sent: outerEnvs,
          waits: from.waits,
          owed: { ...owed, ...more },
        });
      }

  for (const { kind, how } of SCOPES) {
    // the late half of a receive: the envelope is in, and only the watcher's write was to go back
    leaves({
      name: `${kind}: a watcher writes in a receive of the body, and the comparator writes and calls the two equal`,
      meets: 3,
      modes: BOTH,
      run: (mode, opt) => {
        const r = scoped(mode, opt);
        let raised: unknown;
        const threw = thrownBy(() =>
          r.open(kind, () => {
            r.arm('document-watcher', () => {
              r.write({ d: 4 });
              r.arm('equal', () => {
                r.write(E);
                r.refuseSets(1);
              });
            });
            raised = caught(r, () => r.receive(later(1, { c: 51 })));
          }),
        );
        return { r, raised, threw };
      },
      promises: {
        "the receive raises an error of the replica's own, and the scope is stopped: the call throws the same":
          ({ raised, threw }) => {
            expectOwnError(threw);
            expect(raised).toBe(threw);
          },
      },
      shown: { ...PEERS, c: 51, d: 4, ...E },
      owed: { ...PEERS, c: 51 },
    });

    // "the document is asked again after that, as a watcher may write when the baseline moves"
    for (const [what, writes, shown, envs] of [
      ['writes once', 1, { e: 91 }, []],
      ['writes four times', 4, { e: 94 }, []],
      [
        'writes each of the five times',
        5,
        { e: 95 },
        [[1, { e: 95 }, 'plain']],
      ],
    ] as readonly (readonly [string, number, Doc, readonly Sent[]])[])
      leaves({
        name: `${kind}: the clock in the closing take-up, the set back is refused, and a watcher of \`behind\` ${what} as the baseline moves`,
        meets: 1 + 2 * writes,
        modes: BOTH,
        run: (mode, opt) => {
          const r = scoped(mode, opt);
          let n = 90;
          // a watcher is told once until it looks again: it does as the document is read
          const again = (): void => {
            r.write({ e: ++n });
            if (n < 90 + writes)
              r.arm('read', () => r.arm('behind-watcher', again));
          };
          const threw = thrownBy(() =>
            r.open(kind, () => {
              r.write({ a: 1 });
              r.arm('next', () => {
                r.write({ d: 4 });
                r.refuseSets(1);
                r.arm('behind-watcher', again);
              });
            }),
          );
          return { r, threw };
        },
        promises: {
          "the call raises an error of the replica's own": ({ threw }) =>
            expectOwnError(threw),
        },
        shown: { ...PEERS, a: 1, d: 4, ...shown },
        // what it wrote the fifth time waits, as a write of the app does
        sent: envs,
        owed: { ...PEERS, ...valuesOf(envs) },
      });

    // a document that cannot be read as it is set back
    for (const times of [1, 2, 3, 4, 5, 6, 7, 8, 9, Infinity]) {
      const reads = `for ${times === Infinity ? 'the rest of the call' : `${times} read${times > 1 ? 's' : ''}`}`;
      for (const [what, arm, shown] of [
        [
          'the clock raises',
          (r: Scoped) =>
            r.arm('next', () => {
              r.raiseAt('read', { times });
              throw new ArmedRaise('the clock raised');
            }),
          PEERS,
        ],
        [
          'the clock raises, the set back is called equal',
          (r: Scoped) =>
            r.arm('next', () => {
              r.arm('equal', () => {
                r.refuseSets(1);
                r.raiseAt('read', { times });
              });
              throw new ArmedRaise('the clock raised');
            }),
          { ...PEERS, a: 1 },
        ],
        [
          'the clock writes, the comparator raises',
          (r: Scoped) =>
            r.arm('next', () => {
              r.write({ d: 4 });
              r.arm('equal', () => {
                r.raiseAt('read', { times });
                throw new ArmedRaise('the comparator raised');
              });
            }),
          { ...PEERS, a: 1, d: 4 },
        ],
        [
          'the clock writes',
          (r: Scoped) =>
            r.arm('next', () => {
              r.write({ d: 4 });
              r.arm('equal', () => {
                r.raiseAt('read', { times });
              });
            }),
          PEERS,
        ],
      ] as readonly (readonly [string, (r: Scoped) => void, Doc])[]) {
        leaves({
          name: `${kind}: ${what} in the closing take-up, and the document cannot be read ${reads}`,
          meets: 2,
          modes: BOTH,
          run: (mode, opt) => {
            const r = scoped(mode, opt);
            const threw = thrownBy(() =>
              r.open(kind, () => {
                r.write({ a: 1 });
                arm(r);
              }),
            );
            r.disarm();
            return { r, threw };
          },
          promises: {
            'the call throws what was raised first': ({ threw }) => {
              expect(threw).toBeInstanceOf(Error);
              expect((threw as Error).message).not.toContain('read raised');
            },
          },
          shown,
          owed: PEERS,
          late: times === Infinity || 'maybe',
        });
      }
    }

    /** The body's call that raised is caught, and the body goes on. */
    const receiving = (r: Scoped, act: () => void): unknown => {
      r.arm('getter', act);
      return thrownBy(() =>
        r.receive(readingAsks(r, later(1, { c: 51 }), 'origin')),
      );
    };
    const AT_START: Doc = { ...PEERS, l: [7], o: { x: 7, y: 7 } };
    const left = (c: {
      readonly name: string;
      readonly meets: number;
      readonly run: (r: Scoped) => unknown;
      readonly shown: Doc;
      readonly sent?: readonly Sent[];
      readonly waits?: Doc;
      readonly waitsHow?: 'plain' | 'unseen';
      /** What the registers hold in the end beside what was sent. */
      readonly owed?: Doc;
      readonly arrays?: 'unit' | 'index';
      readonly late?: true | 'maybe';
    }): void =>
      leaves({
        name: `${kind}: ${c.name}`,
        meets: c.meets,
        modes: BOTH,
        run: (mode, opt) => {
          const r = scoped(mode, { ...opt, arrays: c.arrays });
          r.receive(envelope(2, { l: [7], o: { x: 7, y: 7 } }, { p: 11 }));
          return { r, threw: c.run(r) };
        },
        promises: {
          'the call throws': ({ threw }) => expect(threw).toBeInstanceOf(Error),
        },
        shown: { ...AT_START, ...c.shown },
        sent: c.sent,
        waits: c.waits,
        waitsHow: c.waitsHow,
        owed: { ...AT_START, ...valuesOf(c.sent ?? []), ...c.owed },
        late: c.late,
      });
    const append = (r: Scoped, item: unknown): void =>
      r.source.update((d) => ({ ...d, l: [...(d['l'] as unknown[]), item] }));

    for (const arrays of ['unit', 'index'] as const) {
      const by = `arrays by ${arrays}`;
      left({
        name: `the body and the clock append to one array, and the set back of the closing take-up is refused, ${by}`,
        arrays,
        meets: 2,
        run: (r) =>
          thrownBy(() =>
            r.open(kind, () => {
              append(r, 'B');
              r.arm('next', () => {
                append(r, 'A');
                r.refuseSets(1);
              });
            }),
          ),
        shown: { l: [7, 'B', 'A'] },
      });
      left({
        name: `the body and a getter append to one array, and the set back is refused, ${by}`,
        arrays,
        meets: 2,
        run: (r) =>
          thrownBy(() =>
            r.open(kind, () => {
              append(r, 'B');
              receiving(r, () => {
                append(r, 'A');
                r.refuseSets(1);
              });
            }),
          ),
        shown: { l: [7, 'B', 'A'] },
      });
      left({
        name: `an array of the body is left shown, and a watcher appends to it as the stopped scope ends, ${by}`,
        arrays,
        meets: 3,
        run: (r) =>
          thrownBy(() =>
            r.open(kind, () => {
              append(r, 'B');
              receiving(r, () => {
                r.write({ e: 90 });
                r.arm('document-watcher', () => r.write({ e: 91 }));
              });
              r.write({ b: 2 });
              r.arm('document-watcher', () => append(r, 'A'));
            }),
          ),
        shown: { l: [7, 'B', 'A'], e: 91 },
      });
      left({
        name: `the set back is refused, and a watcher of \`behind\` puts an item before the body's as the baseline moves, ${by}`,
        arrays,
        meets: 3,
        run: (r) =>
          thrownBy(() =>
            r.open(kind, () => {
              append(r, 'B');
              receiving(r, () => {
                r.write({ e: 90 });
                r.refuseSets(1);
                r.arm('behind-watcher', () =>
                  r.source.update((d) => ({
                    ...d,
                    l: ['A', ...(d['l'] as unknown[])],
                  })),
                );
              });
            }),
          ),
        shown: { l: ['A', 7, 'B'], e: 90 },
      });
      left({
        name: `a watcher appends to an array of a scope opened in the body as it is set back, and the outer body appends after, ${by}`,
        arrays,
        meets: 2,
        run: (r) =>
          thrownBy(() =>
            r.open(kind, () => {
              thrownBy(() =>
                r.open(kind, () => {
                  append(r, 'B');
                  r.arm('next', () => {
                    r.write({ e: 90 });
                    r.arm('document-watcher', () => append(r, 'A'));
                  });
                }),
              );
              append(r, 'O');
            }),
          ),
        shown: { l: [7, 'A'] },
      });
    }

    left({
      name: 'a refused receive leaves a record of a getter shown, the body writes in it, and a watcher writes as the stopped scope ends',
      meets: 3,
      run: (r) =>
        thrownBy(() =>
          r.open(kind, () => {
            receiving(r, () => {
              r.write({ n: { x: 'A' } });
              r.refuseSets(1);
            });
            r.write({ n: { x: 'A', y: 'B' } });
            r.arm('document-watcher', () => r.write({ e: 91 }));
          }),
        ),
      shown: { n: { x: 'A' }, e: 91 },
    });

    left({
      name: 'a write of a subscriber waits as the scope stops, the body writes over it, and a watcher writes as the scope ends',
      meets: 3,
      run: (r) =>
        thrownBy(() =>
          r.open(kind, () => {
            r.write({ c: 3 });
            r.arm('first-subscriber', () => {
              r.write({ a: 80 });
              r.raiseAt('next');
            });
            thrownBy(() => r.sync.flush());
            r.write({ a: 1 });
            r.arm('document-watcher', () => r.write({ e: 91 }));
          }),
        ),
      // the set back was taken before the watcher wrote, so what waited is shown again
      shown: { c: 3, a: 80, e: 91 },
      sent: [[1, { c: 3 }, how]],
      waits: { a: 80 },
    });

    // the body wrote over what waited, or beside it, and was taken back: what waited is as it was
    for (const c of [
      {
        name: 'an item waits in an array and the body writes elsewhere',
        told: (r) => append(r, 'S'),
        body: (r) => r.write({ b: 2 }),
        shown: { l: [7, 'S'], b: 2 },
        waits: { l: [7, 'S'] },
      },
      {
        name: 'a write waits and the body appends to an array',
        told: (r) => r.write({ c: 3 }),
        body: (r) => append(r, 'B'),
        shown: { l: [7, 'B'], c: 3 },
        waits: { c: 3 },
      },
      {
        name: 'an item waits in an array and the body appends after it',
        told: (r) => append(r, 'S'),
        body: (r) => append(r, 'B'),
        shown: { l: [7, 'S', 'B'] },
        waits: { l: [7, 'S'] },
      },
      {
        name: 'an item waits in place of another and the body appends after it, arrays by unit',
        arrays: 'unit',
        told: (r) => r.write({ l: ['S'] }),
        body: (r) => append(r, 'B'),
        shown: { l: ['S', 'B'] },
        waits: { l: ['S'] },
      },
      {
        name: 'an item waits in place of another and the body appends after it, arrays by index',
        arrays: 'index',
        told: (r) => r.write({ l: ['S'] }),
        body: (r) => append(r, 'B'),
        shown: { l: ['S', 'B'] },
        waits: { 'l.0': 'S' },
        waitsHow: 'unseen',
      },
      {
        name: 'a write below a record waits and the body writes beside it',
        told: (r) => r.write({ o: { x: 1, y: 7 } }),
        body: (r) => r.write({ o: { x: 1, y: 2 } }),
        shown: { o: { x: 1, y: 2 } },
        waits: { 'o.x': 1 },
        waitsHow: 'unseen',
      },
      {
        name: 'a new record waits and the body writes in it',
        told: (r) => r.write({ n: { x: 1 } }),
        body: (r) => r.write({ n: { x: 1, y: 2 } }),
        shown: { n: { x: 1, y: 2 } },
        waits: { n: { x: 1 } },
        waitsHow: 'unseen',
      },
      {
        name: 'a write waits and the body leaves an object whose getter raises when it is read',
        told: (r) => r.write({ c: 3 }),
        body: (r) => {
          r.source.update((d) => readingAsks(r, { ...d, b: 2 } as Doc, 'e'));
          r.raiseAt('getter', { times: Infinity });
        },
        shown: { b: 2, c: 3 },
        waits: { c: 3 },
      },
      {
        name: 'a delete waits and the body writes elsewhere',
        told: (r) => r.source.update(({ c: _, ...rest }) => rest),
        body: (r) => r.write({ b: 2 }),
        shown: { c: undefined, b: 2 },
        waits: { c: 'delete' },
      },
      {
        name: 'a delete waits and the body writes there again',
        told: (r) => r.source.update(({ c: _, ...rest }) => rest),
        body: (r) => r.write({ c: 33 }),
        shown: { c: 33 },
        waits: { c: 'delete' },
      },
      {
        name: 'a write waits and the body deletes it',
        told: (r) => r.write({ c: 3 }),
        body: (r) => r.source.update(({ c: _, ...rest }) => rest),
        shown: { c: undefined },
        waits: { c: 3 },
      },
      {
        name: 'a write waits and the body writes over it',
        told: (r) => r.write({ c: 3 }),
        body: (r) => r.write({ c: 33 }),
        shown: { c: 33 },
        waits: { c: 3 },
      },
    ] as readonly {
      readonly name: string;
      readonly arrays?: 'unit' | 'index';
      readonly told: (r: Scoped) => void;
      readonly body: (r: Scoped) => void;
      readonly shown: Doc;
      readonly waits?: Doc;
      readonly waitsHow?: 'unseen';
    }[])
      for (const arrays of c.arrays ? [c.arrays] : (['unit', 'index'] as const))
        left({
          ...c,
          name: `${c.name}${c.arrays ? '' : `, arrays by ${arrays}`}, and the set back of the stopped scope is refused`,
          arrays,
          meets: 3,
          run: (r) =>
            thrownBy(() =>
              r.open(kind, () => {
                r.write({ a: 1 });
                r.arm('first-subscriber', () => {
                  c.told(r);
                  r.raiseAt('next');
                });
                thrownBy(() => r.sync.flush());
                c.body(r);
                r.refuseSets(1);
              }),
            ),
          shown: { a: 1, ...c.shown },
          sent: [[1, { a: 1 }, how]],
        });

    // it was read as the scope stopped, so what waited is known, whatever can be read later
    for (const [what, arm, times] of [
      ...[1, 5, 6, Infinity].map(
        (n) =>
          [
            'after it',
            (r: Scoped) =>
              r.arm('equal', () => r.raiseAt('read', { times: n })),
            n,
          ] as const,
      ),
      [
        'before it nor after',
        (r: Scoped) => r.raiseAt('read', { times: Infinity }),
        Infinity,
      ],
    ] as const)
      left({
        name: `a write waits, the set back of the stopped scope is refused, and the document cannot be read ${what} (${times})`,
        meets: 4,
        run: (r) => {
          const { threw } = stopping(r, kind, () => {
            r.write({ b: 2 });
            r.refuseSets(1);
            arm(r);
          });
          r.disarm();
          return threw;
        },
        shown: { a: 1, b: 2, c: 3 },
        sent: [[1, { a: 1 }, how]],
        waits: { c: 3 },
        late: times === Infinity || 'maybe',
      });

    // the price of rule 10: what waited was never seen to, so it goes with the body's own
    left({
      name: 'a write waits, and the document cannot be read as the scope stops',
      meets: 3,
      run: (r) =>
        thrownBy(() =>
          r.open(kind, () => {
            r.write({ a: 1 });
            r.arm('first-subscriber', () => {
              r.write({ c: 3 });
              r.arm('next', () => {
                r.failReads(0, Infinity);
                throw new ArmedRaise('the clock raised');
              });
            });
            thrownBy(() => r.sync.flush());
            r.readsAgain();
            r.write({ b: 2 });
          }),
        ),
      shown: { a: 1 },
      sent: [[1, { a: 1 }, how]],
    });

    // a subscriber opens a scope, and writes once more after it: each of the two scopes stops while
    // something waits
    for (const [what, last, waits] of [
      ['elsewhere', { e: 5 }, { c: 3, e: 5 }],
      ['at the same place', { c: 30 }, { c: 30 }],
    ] as const)
      left({
        name: `a write waits as a scope inside a telling stops, another one ${what} as the scope around it does, and both set backs are refused`,
        meets: 6,
        run: (r) =>
          thrownBy(() =>
            r.open(kind, () => {
              r.write({ a: 1 });
              r.arm('first-subscriber', () => {
                thrownBy(() =>
                  r.open(kind, () => {
                    r.write({ d: 4 });
                    r.arm('first-subscriber', () => {
                      r.write({ c: 3 });
                      r.raiseAt('next');
                    });
                    thrownBy(() => r.sync.flush());
                    r.write({ b: 2 });
                    r.refuseSets(1);
                  }),
                );
                r.write(last);
                r.raiseAt('next');
              });
              thrownBy(() => r.sync.flush());
              r.write({ b: 22 });
              r.refuseSets(1);
            }),
          ),
        shown: { a: 1, b: 22, d: 4, ...waits },
        sent: [
          [1, { a: 1 }, how],
          [2, { d: 4 }, how],
        ],
        waits,
      });

    // what is pending there is the body's own, which was never seen to wait
    for (const isRefused of [false, true])
      left({
        name: `a getter of an envelope writes, the document cannot be read five times once it was set back${isRefused ? ', which was refused' : ''}, and the body had a write pending`,
        meets: isRefused ? 8 : 7,
        run: (r) =>
          thrownBy(() =>
            r.open(kind, () => {
              r.write({ b: 2 });
              receiving(r, () => {
                r.write({ d: 4 });
                r.arm('equal', () => {
                  if (isRefused) r.refuseSets(1);
                  r.raiseAt('read', { times: 5 });
                });
              });
            }),
          ),
        shown: isRefused ? { b: 2, d: 4 } : {},
        late: 'maybe',
      });

    // the envelope was refused, and whether its value is shown all the same is not known until a
    // read is taken for the answer
    for (const [what, fails, goesOn] of [
      ['once', [true], true],
      ['once, works once and fails again', [true, false, true], false],
    ] as const)
      left({
        name: `a receive of the body is refused, and the read after it fails ${what}`,
        meets: 2 + fails.length,
        run: (r) => {
          const reads = [...fails];
          let raised: unknown;
          const threw = thrownBy(() =>
            r.open(kind, () => {
              r.arm('equal', () => {
                r.refuseSets(1);
                r.arm(
                  'read',
                  () => {
                    if (reads.shift()) throw new ArmedRaise('no read');
                  },
                  { times: fails.length },
                );
              });
              raised = thrownBy(() => r.receive(later(1, { c: 51 })));
              r.write({ b: 2 });
            }),
          );
          expect(threw).toBe(goesOn ? undefined : raised);
          return raised;
        },
        shown: goesOn ? { b: 2 } : {},
        sent: goesOn ? [[1, { b: 2 }, how]] : [],
        late: 'maybe',
      });

    // a getter of what a watcher left shown is not asked as the document is set back
    left({
      name: 'a watcher leaves an object whose getter raises when it is read',
      meets: 2,
      run: (r) =>
        thrownBy(() =>
          r.open(kind, () => {
            r.write({ a: 1 });
            r.arm('next', () => {
              r.write({ d: 4 });
              r.arm('document-watcher', () => {
                r.source.update((d) => readingAsks(r, { ...d, e: 90 }, 'e'));
                r.raiseAt('getter', { times: Infinity });
              });
            });
          }),
        ),
      shown: { e: 90 },
    });
    left({
      name: "a watcher leaves an object whose getter puts the body's document back when it is read",
      meets: 2,
      run: (r) =>
        thrownBy(() =>
          r.open(kind, () => {
            r.write({ a: 1 });
            r.arm('next', () => {
              const kept = untracked(r.source);
              r.write({ d: 4 });
              r.arm('document-watcher', () => {
                r.source.update((d) => readingAsks(r, { ...d, e: 90 }, 'e'));
                r.arm('getter', () => r.source.set({ ...kept, e: 91 }));
              });
            });
          }),
        ),
      shown: { e: 90 },
    });

    left({
      name: 'the body writes a value and takes it away again, and a watcher puts back the document from in between',
      meets: 2,
      run: (r) =>
        thrownBy(() =>
          r.open(kind, () => {
            r.write({ a: 1 });
            const kept = untracked(r.source);
            r.write({ a: PEERS['a'], c: 3 });
            r.arm('next', () => {
              r.write({ d: 4 });
              r.arm('document-watcher', () => r.source.set(kept));
            });
          }),
        ),
      shown: { a: 1 },
    });
    left({
      name: 'a set back takes the write of the body away, and as the stopped scope ends a watcher puts back a document it kept from before',
      meets: 2,
      run: (r) => {
        let back: unknown;
        const threw = thrownBy(() =>
          r.open(kind, () => {
            r.write({ a: 1 });
            const kept = untracked(r.source);
            r.arm('next', () => r.write({ d: 4 }));
            thrownBy(() => r.sync.flush());
            back = r.shown()['a'];
            r.write({ b: 2 });
            r.arm('document-watcher', () => r.source.set(kept));
          }),
        );
        expect(back).toBe(PEERS['a']);
        return threw;
      },
      shown: { a: 1 },
    });
    left({
      name: 'a watcher writes, and one of `behind` puts the document of the body back as the baseline moves',
      meets: 3,
      run: (r) =>
        thrownBy(() =>
          r.open(kind, () => {
            r.write({ a: 1 });
            r.arm('next', () => {
              r.write({ d: 4 });
              const kept = untracked(r.source);
              r.arm('document-watcher', () => {
                r.write({ e: 90 });
                r.arm('read', () =>
                  r.arm('behind-watcher', () => {
                    r.source.set({ ...kept, e: 91 });
                    r.keepsFromNow();
                  }),
                );
              });
            });
          }),
        ),
      shown: { a: 1, d: 4, e: 91 },
    });
    left({
      name: 'the set back is refused, and a watcher of `behind` puts the values of the baseline back as the baseline moves',
      meets: 3,
      run: (r) => {
        const base = untracked(r.source);
        return thrownBy(() =>
          r.open(kind, () => {
            r.write({ a: 1 });
            r.arm('next', () => {
              r.write({ d: 4 });
              r.refuseSets(1);
              r.arm('behind-watcher', () => r.source.set({ ...base }));
            });
          }),
        );
      },
      shown: {},
    });

    // equal values count only where the document is set back to the baseline
    let later9: unknown;
    left({
      name: 'a getter leaves equal values whose own getter answers another one later, and the set back is refused',
      meets: 2,
      run: (r) => {
        later9 = PEERS['e'];
        return thrownBy(() =>
          r.open(kind, () => {
            r.write({ a: 1 });
            receiving(r, () => {
              r.source.update((d) =>
                Object.defineProperty({ ...d }, 'e', {
                  enumerable: true,
                  get: () => later9,
                }),
              );
              r.refuseSets(1);
            });
            later9 = 90;
          }),
        );
      },
      shown: { a: 1, e: 90 },
    });

    // nobody wrote: the body's write stays shown, and the scope around would carry it
    left({
      name: 'the clock raises in the closing take-up of a scope opened in the body, and the set back is refused',
      meets: 2,
      run: (r) =>
        thrownBy(() =>
          r.open(kind, () => {
            thrownBy(() =>
              r.open(kind, () => {
                r.write({ a: 1 });
                r.raiseAt('next');
                r.refuseSets(1);
              }),
            );
            r.write({ b: 2 });
          }),
        ),
      shown: { a: 1 },
    });

    for (const arrays of ['unit', 'index'] as const) {
      const by = `arrays by ${arrays}`;
      // "one made in a scope that a subscriber opened as this one was telling"
      for (const caught of [true, false]) {
        const what = caught ? 'catches the raise' : 'lets the raise go';
        /** A subscriber opens a scope whose closing set back is refused. */
        const opens = (r: Scoped): unknown => {
          const raised = thrownBy(() =>
            r.sync.override(() => {
              append(r, 'S');
              r.arm('next', () => {
                append(r, 'A');
                r.refuseSets(1);
              });
            }),
          );
          if (!caught) throw raised;
          return raised;
        };
        let raised: unknown;
        const expectSame = (threw: unknown): unknown => {
          if (caught) expect(threw).toBe(raised);
          return threw;
        };
        left({
          name: `a subscriber opens a scope as the body tells, its set back is refused, and it ${what}, ${by}`,
          arrays,
          meets: 3,
          run: (r) => {
            const threw = thrownBy(() =>
              r.open(kind, () => {
                r.write({ c: 3 });
                r.arm('first-subscriber', () => {
                  raised = opens(r);
                });
                thrownBy(() => r.sync.flush());
                append(r, 'B');
              }),
            );
            return expectSame(threw);
          },
          shown: { c: 3, l: [7, 'S', 'A'] },
          sent: [[1, { c: 3 }, how]],
        });
        left({
          name: `the same with a scope around the one that tells, and the subscriber ${what}, ${by}`,
          arrays,
          meets: 3,
          run: (r) => {
            const threw = thrownBy(() =>
              r.open(kind, () => {
                thrownBy(() =>
                  r.open(kind, () => {
                    r.write({ c: 3 });
                    r.arm('first-subscriber', () => {
                      raised = opens(r);
                    });
                    thrownBy(() => r.sync.flush());
                  }),
                );
                append(r, 'B');
              }),
            );
            return expectSame(threw);
          },
          shown: { c: 3, l: [7, 'S', 'A'] },
          sent: [[1, { c: 3 }, how]],
        });
        left({
          name: `a subscriber opens a scope that tells, another opens one in that whose set back is refused, and it ${what}, ${by}`,
          arrays,
          meets: 4,
          run: (r) => {
            const threw = thrownBy(() =>
              r.open(kind, () => {
                r.write({ c: 3 });
                r.arm('first-subscriber', () => {
                  thrownBy(() =>
                    r.sync.override(() => {
                      r.write({ b: 2 });
                      r.arm('second-subscriber', () => {
                        raised = opens(r);
                      });
                      thrownBy(() => r.sync.flush());
                    }),
                  );
                });
                thrownBy(() => r.sync.flush());
                append(r, 'B');
              }),
            );
            return expectSame(threw);
          },
          shown: { c: 3, b: 2, l: [7, 'S', 'A'] },
          sent: [
            [1, { c: 3 }, how],
            [2, { b: 2 }, 'bump'],
          ],
        });
      }

      // the other places of that scope where a set back can fail to hold
      for (const [what, body, items] of [
        [
          'its closing take-up cannot read the document, and the set back is refused',
          (r) => {
            append(r, 'S');
            r.raiseAt('read');
            r.refuseSets(1);
          },
          ['S'],
        ],
        [
          'the clock appends too in a flush of its body, and the set back is refused',
          (r) => {
            append(r, 'S');
            r.arm('next', () => {
              append(r, 'A');
              r.refuseSets(1);
            });
            thrownBy(() => r.sync.flush());
          },
          ['S', 'A'],
        ],
        [
          'a getter of an envelope it hands over appends too, and the set back is refused',
          (r) => {
            append(r, 'S');
            receiving(r, () => {
              append(r, 'A');
              r.refuseSets(1);
            });
          },
          ['S', 'A'],
        ],
      ] as readonly (readonly [string, (r: Scoped) => void, string[]])[])
        left({
          name: `a subscriber opens a scope as the body tells, ${what}, and it catches the raise, ${by}`,
          arrays,
          meets: 3,
          run: (r) => {
            let raised: unknown;
            const threw = thrownBy(() =>
              r.open(kind, () => {
                r.write({ c: 3 });
                r.arm('first-subscriber', () => {
                  raised = thrownBy(() => r.sync.override(() => body(r)));
                });
                thrownBy(() => r.sync.flush());
                append(r, 'B');
              }),
            );
            expect(raised).toBeInstanceOf(Error);
            expect(threw).toBe(raised);
            return threw;
          },
          shown: { c: 3, l: [7, ...items] },
          sent: [[1, { c: 3 }, how]],
        });

      // "when the document raised as a take-up set it, and the baseline moved with the write in no
      // register, that counts as a set back that did not hold"
      left({
        name: `a watcher appends to an array of the body and raises, as an emission of the body sets the document, ${by}`,
        arrays,
        meets: 1,
        run: (r) =>
          thrownBy(() =>
            r.open(kind, () => {
              append(r, 'B');
              r.sync.flush();
              r.arm('document-watcher', () => {
                append(r, 'A');
                throw new ArmedRaise('the watcher raised');
              });
              thrownBy(() => r.emit({ c: 3 }));
              append(r, 'C');
            }),
          ),
        shown: { c: 3, l: [7, 'B', 'A'] },
        // an array written under a frontier holds what its author had not met too, so it cites that
        sent: [[1, { l: [7, 'B'] }, kind === 'commitScope' ? 'plain' : how]],
      });
      for (const [what, call, more] of [
        ['a receive', (r) => r.receive(later(1, { e: 51 })), { e: 51 }],
        ['an emission', (r) => r.emit({ e: 90 }), { e: 90 }],
      ] as readonly (readonly [string, (r: Scoped) => void, Doc])[])
        left({
          name: `a watcher appends to an array and raises, as ${what} of a subscriber with no scope of its own sets the document while the body tells, ${by}`,
          arrays,
          meets: 2,
          run: (r) => {
            let raised: unknown;
            const threw = thrownBy(() =>
              r.open(kind, () => {
                r.write({ c: 3 });
                r.arm('first-subscriber', () => {
                  r.arm('document-watcher', () => {
                    append(r, 'A');
                    throw new ArmedRaise('the watcher raised');
                  });
                  raised = thrownBy(() => call(r));
                });
                thrownBy(() => r.sync.flush());
                append(r, 'B');
              }),
            );
            expect(raised).toBeInstanceOf(ArmedRaise);
            expect(threw).toBe(raised);
            return threw;
          },
          shown: { c: 3, ...more, l: [7, 'A'] },
          sent: [[1, { c: 3 }, how]],
        });
      if (kind === 'commitScope')
        left({
          name: `a watcher appends to an array and raises, as the take-up a scope opened in the body closes with sets the document, and the outer body appends after, ${by}`,
          arrays,
          meets: 1,
          run: (r) =>
            thrownBy(() =>
              r.open(kind, () => {
                thrownBy(() =>
                  r.open(kind, () => {
                    append(r, 'B');
                    r.arm('document-watcher', () => {
                      append(r, 'A');
                      throw new ArmedRaise('the watcher raised');
                    });
                  }),
                );
                append(r, 'C');
              }),
            ),
          shown: { l: [7, 'B', 'A'] },
        });
      if (kind === 'commitScope')
        left({
          name: `a watcher appends to an array of the body and raises, as the take-up of that array sets the document, ${by}`,
          arrays,
          meets: 1,
          run: (r) =>
            thrownBy(() =>
              r.open(kind, () => {
                append(r, 'B');
                r.arm('document-watcher', () => {
                  append(r, 'A');
                  throw new ArmedRaise('the watcher raised');
                });
                thrownBy(() => r.sync.flush());
                append(r, 'C');
              }),
            ),
          shown: { l: [7, 'B', 'A'] },
        });
    }

    // the commit loses its fold to a write with a higher epoch, so what the body wrote is taken away
    if (kind === 'commitScope')
      left({
        name: 'a write of the body that lost its fold is put back by the comparator as what a watcher wrote is set back',
        meets: 3,
        run: (r) => {
          r.receive(envelope(3, { a: 50 }, { p: 12, epoch: 3 }));
          return thrownBy(() =>
            r.open(kind, () => {
              r.write({ a: 1 });
              const kept = untracked(r.source);
              r.arm('behind-watcher', () => {
                r.write({ d: 4 });
                r.arm('equal', () => {
                  r.source.set(kept);
                  r.refuseSets(1);
                });
              });
            }),
          );
        },
        shown: { a: 1 },
        sent: [[1, { a: 1 }, how]],
        owed: { a: 50 },
      });

    // the clock left the values of the baseline in another object: there is nothing to set back, but
    // for what a watcher writes as the baseline moves to it
    for (const [what, watcher, isRefused, e] of [
      ['', false, false, PEERS['e']],
      [
        ', and a watcher of `behind` writes as the baseline moves',
        true,
        false,
        PEERS['e'],
      ],
      [
        ', a watcher of `behind` writes as the baseline moves, and the set back is refused',
        true,
        true,
        90,
      ],
    ] as const) {
      const envs: readonly Sent[] = isRefused ? [] : [[1, { b: 2 }, how]];
      leaves({
        name: `${kind}: the clock undoes the body's write in the closing take-up of a scope opened in the body${what}`,
        meets: 1 + Number(watcher) + Number(isRefused),
        modes: BOTH,
        run: (mode, opt) => {
          const r = scoped(mode, opt);
          let inner: unknown;
          const outer = thrownBy(() =>
            r.open(kind, () => {
              inner = thrownBy(() =>
                r.open(kind, () => {
                  r.write({ a: 1 });
                  r.arm('next', () => {
                    r.write({ a: PEERS['a'] });
                    if (!watcher) return;
                    r.arm('behind-watcher', () => {
                      r.write({ e: 90 });
                      if (isRefused) r.refuseSets(1);
                    });
                  });
                }),
              );
              r.write({ b: 2 });
            }),
          );
          return { r, inner, outer };
        },
        promises: {
          [isRefused
            ? 'the inner call throws, and the scope around it is stopped: its call throws the same'
            : 'the inner call throws, and the scope around it goes on']: ({
            inner,
            outer,
          }) => {
            expectOwnError(inner);
            expect(outer).toBe(isRefused ? inner : undefined);
          },
        },
        shown: { ...PEERS, ...valuesOf(envs), e },
        sent: envs,
        owed: { ...PEERS, ...valuesOf(envs) },
      });
    }

    // the stop of a scope that was telling
    leaves({
      name: `${kind}: a subscriber catches the raise of the scope it opened as the body tells, and its set back was refused`,
      meets: 3,
      modes: BOTH,
      run: (mode, opt) => {
        const r = scoped(mode, opt);
        let raised: unknown;
        let first: unknown;
        let second: unknown;
        const threw = thrownBy(() =>
          r.open(kind, () => {
            r.write({ c: 3 });
            r.arm('first-subscriber', () => {
              raised = thrownBy(() =>
                r.sync.override(() => {
                  r.write({ a: 1 });
                  r.arm('next', () => {
                    r.write({ d: 4 });
                    r.refuseSets(1);
                  });
                }),
              );
            });
            first = thrownBy(() => r.sync.flush());
            second = thrownBy(() => r.sync.flush());
          }),
        );
        return { r, raised, first, second, threw };
      },
      promises: {
        'the flush that told it, every later call of the body, and the scope throw that raise':
          ({ raised, first, second, threw }) => {
            expectOwnError(raised);
            expect(first).toBe(raised);
            expect(second).toBe(raised);
            expect(threw).toBe(raised);
          },
      },
      shown: { ...PEERS, c: 3, a: 1, d: 4 },
      sent: [[1, { c: 3 }, how]],
      owed: { ...PEERS, c: 3 },
    });
    leaves({
      name: `${kind}: a subscriber catches the raise of the scope it opened as the body tells, whose set back was refused, and writes, and the clock raises on that write`,
      meets: 3,
      modes: BOTH,
      run: (mode, opt) => {
        const r = scoped(mode, opt);
        let raised: unknown;
        let first: unknown;
        let second: unknown;
        const threw = thrownBy(() =>
          r.open(kind, () => {
            r.write({ c: 3 });
            r.arm('first-subscriber', () => {
              raised = thrownBy(() =>
                r.sync.override(() => {
                  r.write({ a: 1 });
                  r.arm('next', () => {
                    r.write({ d: 4 });
                    r.refuseSets(1);
                  });
                }),
              );
              r.write({ e: 90 });
              r.raiseAt('next');
            });
            first = thrownBy(() => r.sync.flush());
            second = thrownBy(() => r.sync.flush());
          }),
        );
        return { r, raised, first, second, threw };
      },
      promises: {
        'the flush that told it, a later call of the body, and the scope throw the raise of that scope':
          ({ raised, first, second, threw }) => {
            expectOwnError(raised);
            expect(first).toBe(raised);
            expect(second).toBe(raised);
            expect(threw).toBe(raised);
          },
      },
      shown: { ...PEERS, c: 3, a: 1, d: 4, e: 90 },
      sent: [
        [1, { c: 3 }, how],
        [2, { e: 90 }, 'plain'],
      ],
      owed: { ...PEERS, c: 3, e: 90 },
    });
    scenario({
      name: `${kind}: a subscriber raises as the body tells, and the next one catches the raise of a scope whose set back was refused`,
      meets: 4,
      modes: BOTH,
      run: (mode) => {
        const r = scoped(mode);
        let raised: unknown;
        let first: unknown;
        let second: unknown;
        const threw = thrownBy(() =>
          r.open(kind, () => {
            r.write({ c: 3 });
            r.arm('first-subscriber', () => {
              r.arm('second-subscriber', () => {
                raised = thrownBy(() =>
                  r.sync.override(() => {
                    r.write({ a: 1 });
                    r.arm('next', () => {
                      r.write({ d: 4 });
                      r.refuseSets(1);
                    });
                  }),
                );
              });
              const error = new ArmedRaise('the first subscriber raised');
              r.raises.push(error);
              throw error;
            });
            first = thrownBy(() => r.sync.flush());
            second = thrownBy(() => r.sync.flush());
          }),
        );
        return { r, raised, first, second, threw };
      },
      promises: {
        'the flush and the scope throw what the first one raised, and a later call of the body the raise that stopped it':
          ({ r, raised, first, second, threw }) => {
            expectRaise(r, first);
            expectOwnError(raised);
            expect(second).toBe(raised);
            expectRaise(r, threw);
          },
      },
    });
    left({
      name: 'a subscriber opens a scope as the body tells, that scope is stopped, and the set back at its end is refused',
      meets: 3,
      run: (r) =>
        thrownBy(() =>
          r.open(kind, () => {
            r.write({ c: 3 });
            r.arm('first-subscriber', () => {
              thrownBy(() =>
                r.sync.override(() => {
                  r.write({ a: 1 });
                  r.arm('next', () => r.write({ d: 4 }));
                  thrownBy(() => r.sync.flush());
                  append(r, 'S');
                  r.refuseSets(1);
                }),
              );
            });
            thrownBy(() => r.sync.flush());
            append(r, 'B');
          }),
        ),
      shown: { c: 3, l: [7, 'S'] },
      sent: [[1, { c: 3 }, how]],
    });

    // every read between a raise and the end of the call
    left({
      name: 'the document cannot be read as the closing take-up starts',
      meets: 1,
      run: (r) => {
        const threw = thrownBy(() =>
          r.open(kind, () => {
            r.write({ a: 1 });
            r.raiseAt('read');
          }),
        );
        expectRaise(r, threw);
        return threw;
      },
      shown: {},
    });
    left({
      name: 'the document cannot be read as the closing take-up starts, and the set back is refused',
      meets: 2,
      run: (r) => {
        const threw = thrownBy(() =>
          r.open(kind, () => {
            r.write({ a: 1 });
            r.raiseAt('read');
            r.refuseSets(1);
          }),
        );
        expectRaise(r, threw);
        return threw;
      },
      shown: { a: 1 },
    });
    // the replica never saw what the body wrote: it may not be told from a write of the app
    left({
      name: 'the document cannot be read from the closing take-up to the end of the call, and the set back is refused',
      meets: 3,
      run: (r) => {
        const threw = thrownBy(() =>
          r.open(kind, () => {
            r.write({ a: 1 });
            r.raiseAt('read', { times: Infinity });
            r.refuseSets(1);
          }),
        );
        expectRaise(r, threw);
        return threw;
      },
      shown: { a: 1 },
      late: true,
    });
    left({
      name: 'the document cannot be read as the take-up a scope opened in the body closes with starts, and the set back is refused',
      meets: 2,
      run: (r) =>
        thrownBy(() =>
          r.open(kind, () => {
            thrownBy(() =>
              r.open(kind, () => {
                append(r, 'B');
                r.raiseAt('read');
                r.refuseSets(1);
              }),
            );
            append(r, 'O');
          }),
        ),
      shown: { l: [7, 'B'] },
    });
    left({
      name: 'a getter writes as the body hands an envelope over, and the document cannot be read for the rest of that call',
      meets: 2,
      run: (r) => {
        let raised: unknown;
        const threw = thrownBy(() =>
          r.open(kind, () => {
            r.write({ a: 1 });
            raised = receiving(r, () => {
              r.write({ e: 90 });
              r.raiseAt('read', { times: Infinity });
            });
            r.disarm();
            r.write({ b: 2 });
          }),
        );
        expectOwnError(raised);
        expect(threw).toBe(raised);
        return threw;
      },
      // where it is not known what is shown, a scope stops at what is owed
      shown: {},
    });
    left({
      name: 'the clock writes in a flush of the body, and the document cannot be read for the rest of that call',
      meets: 2,
      run: (r) => {
        let raised: unknown;
        const threw = thrownBy(() =>
          r.open(kind, () => {
            r.write({ a: 1 });
            r.arm('next', () => {
              r.write({ d: 4 });
              r.raiseAt('read', { times: Infinity });
            });
            raised = thrownBy(() => r.sync.flush());
            r.disarm();
            r.write({ b: 2 });
          }),
        );
        expectOwnError(raised);
        // whether the clock wrote was open until the take-up the scope closes with
        expectOwnError(threw);
        expect(threw).not.toBe(raised);
        return threw;
      },
      shown: {},
    });
    // "whether it wrote stays open, and the first read that works tells"
    for (const [what, act, envs] of [
      [
        'the body goes on: nobody wrote, and the scope goes on',
        () => undefined,
        [[1, { a: 1 }, how]],
      ],
      [
        'the body flushes and writes: nobody wrote, and the scope goes on',
        (r) => {
          r.sync.flush();
          r.write({ b: 2 });
        },
        [
          [1, { a: 1 }, how],
          [2, { b: 2 }, how],
        ],
      ],
      [
        'the body writes first, which may not be told from a write of the clock: all of it goes back',
        (r) => r.write({ b: 2 }),
        [],
      ],
    ] as readonly (readonly [string, (r: Scoped) => void, readonly Sent[]])[])
      scenario({
        name: `${kind}: the clock raises in a flush of the body, the document cannot be read for the rest of that call, and ${what}`,
        meets: 2,
        modes: BOTH,
        run: (mode) => {
          const r = scoped(mode);
          let raised: unknown;
          const threw = thrownBy(() =>
            r.open(kind, () => {
              r.write({ a: 1 });
              r.arm('next', () => {
                r.raiseAt('read', { times: Infinity });
                throw new ArmedRaise('the clock raised');
              });
              raised = thrownBy(() => r.sync.flush());
              r.disarm();
              act(r);
            }),
          );
          return { r, raised, threw };
        },
        promises: {
          'the flush throws what the clock raised': ({ raised }) =>
            expect((raised as Error).message).toBe('the clock raised'),
          [envs.length
            ? 'the call returns'
            : 'the call throws an error of its own']: ({ threw }) =>
            envs.length ? expect(threw).toBeUndefined() : expectOwnError(threw),
          'what the document shows is what was sent': ({ r }) =>
            expectSettled(r, { ...PEERS, ...valuesOf(envs) }, envs),
        },
      });
    left({
      name: 'the comparator refuses, a watcher of `behind` writes as the baseline moves, and the document cannot be read from then on: only that write goes out',
      meets: 4,
      run: (r) => {
        const threw = thrownBy(() =>
          r.open(kind, () => {
            r.write({ a: 1 });
            r.arm('next', () => {
              r.write({ d: 4 });
              r.arm('equal', () => {
                r.arm('behind-watcher', () => {
                  r.write({ e: 90 });
                  r.raiseAt('read', { times: Infinity });
                });
                throw new ArmedRaise('the comparator raised');
              });
            });
          }),
        );
        return threw;
      },
      shown: { a: 1, d: 4, e: 90 },
      sent: [[1, { e: 90 }, 'plain']],
      late: true,
    });
    left({
      name: 'a watcher writes once a write of the body is taken up, and the document cannot be read for the rest of that call',
      meets: 3,
      run: (r) => {
        let raised: unknown;
        const threw = thrownBy(() =>
          r.open(kind, () => {
            r.write({ a: 1 });
            r.arm('next', () =>
              r.arm('behind-watcher', () => {
                r.write({ e: 90 });
                r.raiseAt('read', { times: Infinity });
              }),
            );
            raised = thrownBy(() => r.sync.flush());
            r.disarm();
            r.write({ b: 2 });
          }),
        );
        // a commit sets the document in that take-up, so it did not happen
        if (kind === 'commitScope') expect(r.raises).toContain(raised);
        else expectOwnError(raised);
        expect(threw).toBe(raised);
        return threw;
      },
      ...(kind === 'commitScope'
        ? { shown: {} }
        : {
            shown: { a: 1 },
            sent: [[1, { a: 1 }, how]] as readonly Sent[],
          }),
    });
    // the first read that works tells which of the two the document shows
    left({
      name: 'a watcher raises as the document is set back, and it cannot be read for the rest of the call: the old values are not sent',
      meets: 3,
      run: (r) =>
        thrownBy(() =>
          r.open(kind, () => {
            r.write({ a: 1 });
            r.arm('next', () => {
              r.write({ d: 4 });
              r.arm('document-watcher', () => {
                r.raiseAt('read', { times: Infinity });
                throw new ArmedRaise('the watcher raised');
              });
            });
          }),
        ),
      shown: {},
      late: true,
    });
    left({
      name: 'the clock raises, the comparator writes and calls the set back equal, and the next two reads of the document raise',
      meets: 4,
      run: (r) =>
        thrownBy(() =>
          r.open(kind, () => {
            r.write({ a: 1 });
            r.arm('next', () => {
              r.arm('equal', () => {
                r.write({ e: 90 });
                r.refuseSets(1);
                r.raiseAt('read', { times: 2 });
              });
              throw new ArmedRaise('the clock raised');
            });
          }),
        ),
      shown: { a: 1, e: 90 },
    });
    left({
      name: 'the clock writes in a flush of the body, the comparator raises, the document cannot be read for the rest of that call, and the body writes on',
      meets: 3,
      run: (r) =>
        thrownBy(() =>
          r.open(kind, () => {
            r.write({ a: 1 });
            r.arm('next', () => {
              r.write({ d: 4 });
              r.arm('equal', () => {
                r.raiseAt('read', { times: Infinity });
                throw new ArmedRaise('the comparator raised');
              });
            });
            thrownBy(() => r.sync.flush());
            r.disarm();
            r.write({ b: 2 });
          }),
        ),
      shown: { a: 1, d: 4, b: 2 },
    });
    left({
      name: 'the comparator writes and raises, the next read raises, a watcher of `behind` writes as the baseline moves, and the document cannot be read from then on: only that write goes out',
      meets: 5,
      run: (r) =>
        thrownBy(() =>
          r.open(kind, () => {
            r.write({ a: 1 });
            r.arm('next', () => {
              r.arm('equal', () => {
                r.write({ c: 30 });
                r.arm('read', () => {
                  r.arm('behind-watcher', () => {
                    r.write({ e: 90 });
                    r.raiseAt('read', { times: Infinity });
                  });
                  throw new ArmedRaise('read raised');
                });
                throw new ArmedRaise('the comparator raised');
              });
              throw new ArmedRaise('the clock raised');
            });
          }),
        ),
      shown: { a: 1, c: 30, e: 90 },
      sent: [[1, { e: 90 }, 'plain']],
      late: true,
    });
    for (const [reads, times] of [
      ['for the rest of that call', Infinity],
      ['once', 1],
    ] as const) {
      const isOver = times === Infinity;
      scenario({
        name: `${kind}: a subscriber writes as the body tells, and the document cannot be read ${reads}`,
        meets: 2,
        modes: BOTH,
        run: (mode) => {
          const r = scoped(mode);
          let raised: unknown;
          const threw = thrownBy(() =>
            r.open(kind, () => {
              r.write({ a: 1 });
              r.arm('first-subscriber', () => {
                r.write({ e: 90 });
                r.raiseAt('read', { times });
              });
              raised = thrownBy(() => r.sync.flush());
              r.disarm();
              r.write({ b: 2 });
            }),
          );
          return { r, raised, threw };
        },
        promises: isOver
          ? {
              'the flush raises what the read raised, and the scope is stopped: the call throws the same':
                ({ r, raised, threw }) => {
                  expect(r.raises).toContain(raised);
                  expect(threw).toBe(raised);
                },
              'the scope goes back to what the baseline holds, and nothing else is sent':
                ({ r }) =>
                  expectSettled(r, { ...PEERS, a: 1 }, [[1, { a: 1 }, how]]),
            }
          : {
              "the subscriber's write goes out plain, and what the body wrote after under the conditions":
                ({ r, raised, threw }) => {
                  expect([raised, threw]).toEqual([undefined, undefined]);
                  expectSettled(r, { ...PEERS, a: 1, e: 90, b: 2 }, [
                    [1, { a: 1 }, how],
                    [2, { e: 90 }, 'plain'],
                    [3, { b: 2 }, how],
                  ]);
                },
            },
      });
    }
    left({
      name: 'a stopped scope ends, and the document cannot be read for the rest of the call',
      meets: 2,
      run: (r) => {
        const threw = thrownBy(() =>
          r.open(kind, () => {
            r.write({ a: 1 });
            r.arm('next', () => r.write({ d: 4 }));
            thrownBy(() => r.sync.flush());
            r.write({ b: 2 });
            r.raiseAt('read', { times: Infinity });
          }),
        );
        expectOwnError(threw);
        return threw;
      },
      shown: {},
      late: true,
    });
  }

  // what a call that raised left shown, in a document that keeps it, and what the app or a peer does
  for (const { kind, how } of SCOPES) {
    const START_HERE: Doc = { ...PEERS, l: [7], o: { x: 7, y: 7 } };
    const after = (c: {
      readonly name: string;
      /** What is left shown as `run` begins. */
      readonly values: Doc;
      readonly arrays?: 'unit' | 'index';
      readonly run: (r: Scoped) => void;
      /** What the document shows while it keeps the rest. */
      readonly shown: Doc;
      readonly sent?: readonly Sent[];
      readonly owed: Doc;
    }): void =>
      scenario({
        name: `${kind}: a write is left shown, and ${c.name}`,
        meets: 2,
        modes: BOTH,
        run: (mode) => {
          const r = scoped(mode, {
            arrays: c.arrays,
            keeps: leftOf({ ...START_HERE, ...c.values }, START_HERE),
          });
          r.receive(envelope(2, { l: [7], o: { x: 7, y: 7 } }, { p: 11 }));
          const threw = thrownBy(() =>
            r.open(kind, () => {
              r.write(c.values);
              r.raiseAt('next');
              r.refuseSets(1);
            }),
          );
          r.disarm();
          const left = { shown: r.shown(), settled: r.sync.settled() };
          c.run(r);
          return { r, threw, left };
        },
        promises: {
          'the call threw what was raised, and what it wrote was left shown': ({
            r,
            threw,
            left,
          }) => {
            expectRaise(r, threw);
            expect(left).toEqual({
              shown: { ...START_HERE, ...c.values },
              settled: false,
            });
          },
          'that is what is shown and sent, here and at a peer': ({ r }) => {
            const shown = { ...START_HERE, ...c.shown };
            const owed = { ...START_HERE, ...c.owed };
            if (leftOf(shown, owed).length) expectLeft(r, shown, owed, c.sent);
            else expectSettled(r, owed, c.sent, { late: 'maybe' });
          },
        },
      });

    after({
      name: 'the same call is made again: it raises, and once the document lets go it returns and its write goes out',
      values: { a: 1 },
      run: (r) => {
        const again = (): void => r.open(kind, () => r.write({ a: 1 }));
        expectOwnError(thrownBy(again));
        expect(r.shown()['a']).toBe(1);
        r.keepsNothing();
        again();
      },
      shown: { a: 1 },
      sent: [[1, { a: 1 }, how]],
      owed: { a: 1 },
    });
    after({
      name: 'another value is written there: it goes out',
      values: { a: 1 },
      run: (r) => r.write({ a: 2 }),
      shown: { a: 2 },
      sent: [[1, { a: 2 }, 'plain']],
      owed: { a: 2 },
    });
    after({
      name: 'the app writes elsewhere: that goes out alone',
      values: { a: 1 },
      run: (r) => r.write({ b: 20 }),
      shown: { a: 1, b: 20 },
      sent: [[1, { b: 20 }, 'plain']],
      owed: { b: 20 },
    });
    after({
      name: 'a peer writes there: its value is shown',
      values: { a: 1 },
      run: (r) => r.receive(later(1, { a: 50 })),
      shown: { a: 50 },
      owed: { a: 50 },
    });
    after({
      name: 'a peer writes elsewhere: its value is shown, and the rest is still owed',
      values: { a: 1 },
      run: (r) => r.receive(later(1, { b: 50 })),
      shown: { a: 1, b: 50 },
      owed: { b: 50 },
    });
    after({
      name: 'a peer writes the value that is owed there: the envelope is taken, and it is still owed',
      values: { a: 1 },
      run: (r) => {
        r.receive(later(1, { a: PEERS['a'] }));
        expect(r.sync.watermark()['x']).toBe(1);
      },
      shown: { a: 1 },
      owed: {},
    });
    after({
      name: 'a peer writes below it: only what is below changes, and the rest is still owed',
      values: { o: { x: 1, y: 2 } },
      run: (r) => {
        const env = later(1, { x: 50 });
        const ops = env.ops.map((op) => ({ ...op, path: ['o', 'x'] }));
        r.receive({ ...env, ops });
      },
      shown: { o: { x: 50, y: 2 } },
      owed: { o: { x: 50, y: 7 } },
    });
    after({
      name: 'the replica is seeded: the seed holds it, and nothing is owed',
      values: { a: 1 },
      run: (r) => {
        r.sync.seed();
        expect(r.sync.settled()).toBe(true);
      },
      shown: { a: 1 },
      sent: [[1, { '': { ...START_HERE, a: 1 } }, 'seed']],
      owed: { a: 1 },
    });
    after({
      name: 'a checkpoint is made: it holds what is owed',
      values: { a: 1 },
      run: (r) => expect(r.sync.snapshot().root).toEqual(START_HERE),
      shown: { a: 1 },
      owed: {},
    });
    after({
      name: 'the app takes away what no register holds: nothing is sent',
      values: { n: { x: 'B' } },
      run: (r) => {
        r.keepsNothing();
        r.source.update(({ n: _, ...rest }) => rest);
      },
      shown: {},
      owed: {},
    });
    after({
      name: 'the app takes away a part of what no register holds: nothing is sent, and the rest goes too',
      values: { n: { x: 'B', z: 'C' } },
      run: (r) => {
        r.keepsNothing();
        r.write({ n: { z: 'C' } });
      },
      shown: {},
      owed: {},
    });
    after({
      name: 'the app takes away what a register holds: that goes out',
      values: { a: 1 },
      run: (r) => r.source.update(({ a: _, ...rest }) => rest),
      shown: { a: undefined },
      sent: [[1, { a: 'delete' }, 'plain']],
      owed: { a: undefined },
    });
    after({
      name: 'its array is written again: the whole array goes out',
      values: { l: [7, 'B'] },
      run: (r) => r.write({ l: [7, 'B', 'C'] }),
      shown: { l: [7, 'B', 'C'] },
      sent: [[1, { l: [7, 'B', 'C'] }, 'plain']],
      owed: { l: [7, 'B', 'C'] },
    });
    after({
      name: 'an item of its array is written, arrays by unit: the whole array goes out',
      values: { l: [7, 'B'] },
      arrays: 'unit',
      run: (r) => r.write({ l: [7, 'C'] }),
      shown: { l: [7, 'C'] },
      sent: [[1, { l: [7, 'C'] }, 'plain']],
      owed: { l: [7, 'C'] },
    });
    after({
      name: 'an item of its array is written past the end peers have, arrays by index: it is dropped here, as peers would drop it',
      values: { l: [7, 'B'] },
      arrays: 'index',
      run: (r) => r.write({ l: [7, 'C'] }),
      shown: {},
      owed: {},
    });
    after({
      name: 'the app writes below it: that goes out alone, and the rest is still owed',
      values: { n: { x: 'B' } },
      run: (r) => r.write({ n: { x: 'B', y: 'X' } }),
      shown: { n: { x: 'B', y: 'X' } },
      // nothing is held at that path, so a plain write cites nothing
      sent: [[1, { 'n.y': 'X' }, 'unseen']],
      owed: { n: { y: 'X' } },
    });
  }

  // the next try holds where no place that was to go still shows what it showed
  for (const { kind, how } of SCOPES)
    scenario({
      name: `${kind}: a set back is refused, and a watcher writes elsewhere on every set after it`,
      meets: 3,
      modes: BOTH,
      run: (mode) => {
        const r = scoped(mode);
        let n = 90;
        const again = (): void => {
          r.write({ e: ++n });
          r.arm('read', () => r.arm('document-watcher', again));
        };
        const threw = thrownBy(() =>
          r.open(kind, () => {
            r.write({ a: 1 });
            r.arm('next', () => {
              r.arm('equal', () => {
                r.refuseSets(1);
                r.arm('document-watcher', again);
              });
              throw new ArmedRaise('the clock raised');
            });
          }),
        );
        const ended = { shown: r.shown(), settled: r.sync.settled() };
        r.disarm();
        const next = thrownBy(() => r.open(kind, () => r.write({ b: 2 })));
        return { r, threw, ended, next };
      },
      promises: {
        'the call throws what was raised, and as it ends only the write of the watcher is shown':
          ({ threw, ended }) => {
            expect((threw as Error).message).toBe('the clock raised');
            expect(ended).toEqual({
              shown: { ...PEERS, e: 91 },
              settled: true,
            });
          },
        'that write goes out plain, and the next scope is taken': ({
          r,
          next,
        }) => {
          expect(next).toBeUndefined();
          expectSettled(r, { ...PEERS, e: 91, b: 2 }, [
            [1, { e: 91 }, 'plain'],
            [2, { b: 2 }, how],
          ]);
        },
      },
    });

  // nothing was read since the body wrote, so its write and the app's cannot be told apart
  for (const { kind } of SCOPES)
    leaves({
      name: `${kind}: the document cannot be read from the closing take-up on, the set back is refused, and the app writes before it can be read: that goes back unsent too`,
      meets: 3,
      modes: BOTH,
      run: (mode, opt) => {
        const r = scoped(mode, opt);
        const threw = thrownBy(() =>
          r.open(kind, () => {
            r.write({ a: 1 });
            r.raiseAt('read', { times: Infinity });
            r.refuseSets(1);
          }),
        );
        r.disarm();
        const settled = r.sync.settled();
        r.write({ c: 30 });
        return { r, threw, settled };
      },
      promises: {
        'the call throws what was raised first, and the app is told before it writes':
          ({ r, threw, settled }) => {
            expectRaise(r, threw);
            expect(settled).toBe(false);
          },
      },
      shown: { ...PEERS, a: 1, c: 30 },
      owed: PEERS,
      late: true,
    });

  // the document can be read again at any later read of the call
  for (const { kind } of SCOPES)
    for (const inFlush of [false, true])
      for (let nth = 2; nth < 30; nth++) {
        const times = nth >> 1;
        const oneMore = nth % 2 === 1;
        leaves({
          name: `${kind}: the clock writes in ${inFlush ? 'a flush of the body' : 'the closing take-up'}, the set back is called equal, and the next ${times} reads of the document raise${oneMore ? ', and the one after the next' : ''}`,
          meets: 2,
          run: (mode, opt) => {
            const r = scoped(mode, opt);
            const threw = thrownBy(() =>
              r.open(kind, () => {
                r.write({ a: 1 });
                r.arm('next', () => {
                  r.write({ d: 4 });
                  r.arm('equal', () => {
                    r.refuseSets(1);
                    let left = times;
                    const raises = (): void => {
                      if (--left) r.arm('read', raises);
                      else if (oneMore) r.raiseAt('read', { skip: 1 });
                      throw new ArmedRaise('read raised');
                    };
                    r.arm('read', raises);
                  });
                });
                if (inFlush) thrownBy(() => r.sync.flush());
              }),
            );
            // what still raises then is thrown by a flush of the app, which sends nothing
            for (let flushes = 0; flushes < times; flushes++)
              thrownBy(() => r.sync.flush());
            return { r, threw };
          },
          promises: {
            'the call throws, and nothing was sent': ({ r, threw }) => {
              expectOwnError(threw);
              expect(r.heard[0]).toEqual([]);
            },
          },
          shown: { ...PEERS, a: 1, d: 4 },
          owed: PEERS,
          late: 'maybe',
        });
      }

  // the app writes before the replica could read again: only what is in neither of the two documents
  // it may show is known to be a write of the app
  for (const { kind } of SCOPES)
    for (const [what, wrote, isRefused, app, shown, envs, owed, sentBeside] of [
      [
        'the body wrote a record, which stays shown, and the app writes in it: only that goes out',
        { n: { x: 'B' } },
        true,
        { n: { x: 'B', y: 'X' } },
        { n: { x: 'B', y: 'X' } },
        // no register holds the record, so with the rest gone the write is one of the record
        [[1, { n: { y: 'X' } }, 'unseen']],
        { n: { y: 'X' } },
        [[1, { 'n.y': 'X' }, 'unseen']],
      ],
      [
        "the body's write stays shown, and the app writes elsewhere: only that goes out",
        { a: 1 },
        true,
        { c: 30 },
        { a: 1, c: 30 },
        [[1, { c: 30 }, 'plain']],
        { c: 30 },
      ],
      [
        'the document was set back, and the app writes elsewhere: only that goes out',
        { a: 1 },
        false,
        { c: 30 },
        { c: 30 },
        [[1, { c: 30 }, 'plain']],
        { c: 30 },
      ],
      [
        'the document was set back, and the app writes where the body did: only that goes out',
        { a: 1 },
        false,
        { a: 2 },
        { a: 2 },
        [[1, { a: 2 }, 'plain']],
        { a: 2 },
      ],
      [
        'two writes of the body stay shown, and the app puts the old value of one back: nothing goes out',
        { a: 1, b: 2 },
        true,
        { a: PEERS['a'] },
        { b: 2 },
        [],
        {},
      ],
    ] as readonly (readonly [
      string,
      Doc,
      boolean,
      Doc,
      Doc,
      readonly Sent[],
      Doc,
      (readonly Sent[])?,
    ])[])
      leaves({
        name: `${kind}: the document cannot be read from its set back to the end of the call, ${what}`,
        meets: 3,
        modes: BOTH,
        run: (mode, opt) => {
          const r = scoped(mode, opt);
          const threw = thrownBy(() =>
            r.open(kind, () => {
              r.write(wrote);
              r.arm('next', () => {
                r.arm('equal', () => {
                  if (isRefused) r.refuseSets(1);
                  r.raiseAt('read', { times: Infinity });
                });
                throw new ArmedRaise('the clock raised');
              });
            }),
          );
          r.disarm();
          r.write(app);
          return { r, threw };
        },
        promises: {
          'the call throws what was raised first': ({ threw }) =>
            expect((threw as Error).message).toBe('the clock raised'),
        },
        shown: { ...PEERS, ...shown },
        sent: envs,
        sentBeside,
        owed: { ...PEERS, ...owed },
        late: true,
      });
  for (const { kind, how } of SCOPES) {
    /** `c` waited as the scope stopped, and the document keeps `b` of the body. */
    const keeping = (mode: Mode, body: Doc = {}): Scoped => {
      const r = scoped(mode, { keeps: leftOf({ b: 2 }, { b: 6 }) });
      stopping(r, kind, () => {
        r.write({ b: 2, ...body });
        r.refuseSets(1);
      });
      r.disarm();
      expect(r.shown()).toEqual({ ...STOPPED_AT, b: 2, ...body });
      expect(r.sync.settled()).toBe(false);
      return r;
    };
    const FIRST: Sent = [1, { a: 1 }, how];
    const HELD: Doc = { ...PEERS, a: 1 };
    const C: Waiting = [{ c: 3 }, 'plain'];

    const loads =
      (env: OpEnvelope, shown: Doc) =>
      (r: Scoped): void => {
        r.sync.hydrate(checkpoint(BASE, env));
        expect(r.shown()).toEqual(shown);
        r.receive(env); // a duplicate, for the peer of the comparison
      };

    // what waits is taken up before all that comes after it, as if the set back had held
    for (const [what, act, wrote, envs] of [
      [
        'a peer writes there earlier',
        (r) => r.receive(later(1, { c: 51 })),
        {},
      ],
      [
        'a peer writes there later',
        (r) => r.receive(envelope(2, { c: 51 }, { p: 5000 })),
        { c: 51 },
      ],
      [
        'a peer writes there later what is held there',
        (r) => r.receive(envelope(2, { c: PEERS['c'] }, { p: 5000 })),
        { c: PEERS['c'] },
      ],
      [
        'a peer writes beside it',
        (r) => r.receive(later(1, { e: 51 })),
        { e: 51 },
      ],
      [
        'the app writes there',
        (r) => r.write({ c: 99 }),
        { c: 99 },
        [[3, { c: 99 }, 'unseen']],
      ],
      [
        'the app writes there what is held there',
        (r) => r.write({ c: PEERS['c'] }),
        { c: PEERS['c'] },
        [[3, { c: PEERS['c'] }, 'unseen']],
      ],
      [
        'the app writes beside it',
        (r) => r.write({ d: 4 }),
        { d: 4 },
        [[3, { d: 4 }, 'plain']],
      ],
      [
        'the app deletes it',
        (r) => r.source.update(({ c: _, ...rest }) => rest),
        { c: undefined },
        [[3, { c: 'delete' }, 'unseen']],
      ],
      [
        'a checkpoint comes in, which the document does not take',
        (r) => thrownBy(() => r.sync.hydrate(checkpoint(BASE))),
        {},
      ],
    ] as readonly (readonly [
      string,
      (r: Scoped) => void,
      Doc,
      (readonly Sent[])?,
    ])[])
      scenario({
        name: `${kind}: a write waited as the scope stopped, the document keeps what is left shown, and ${what}`,
        modes: BOTH,
        meets: 3,
        run: (mode) => {
          const r = keeping(mode);
          act(r);
          return { r };
        },
        promises: {
          'what waited goes out before it, and is not what the document keeps':
            ({ r }) =>
              expectLeft(
                r,
                { ...STOPPED_AT, b: 2, ...wrote },
                { ...STOPPED_AT, ...wrote },
                [FIRST, [2, ...C], ...(envs ?? [])],
              ),
          'once the document lets go all is as if the set back had held': (
            { r },
            mode,
          ) => {
            const held = scoped(mode, {});
            stopping(held, kind, () => held.write({ b: 2 }));
            held.disarm();
            expect(held.sync.settled()).toBe(true);
            act(held);
            r.keepsNothing();
            for (const one of [r, held]) {
              one.sync.flush();
              one.sync.flush();
            }
            expect(r.shown()).toEqual(held.shown());
            expect(r.sync.snapshot().root).toEqual(held.sync.snapshot().root);
          },
        },
      });

    for (const [what, act, end, envs, body] of [
      [
        'the app writes there as the document lets go',
        (r) => {
          r.write({ c: 99 });
          r.keepsNothing();
          r.sync.flush();
        },
        { ...HELD, c: 99 },
        [[2, { c: 99 }, 'plain']],
      ],
      [
        'a checkpoint comes in',
        loads(later(1, { b: 61 }), { ...STOPPED_AT, b: 61 }),
        { ...STOPPED_AT, b: 61 },
        [[2, { c: 3 }, 'plain']],
      ],
      [
        'a checkpoint comes in that was written there',
        loads(later(1, { b: 61, c: 51 }), { ...STOPPED_AT, b: 61 }),
        { ...STOPPED_AT, b: 61 },
        [[2, { c: 3 }, 'plain']],
      ],
      [
        'the app seeds',
        (r) => r.sync.seed(),
        { ...STOPPED_AT, b: 2 },
        [[2, { '': { ...STOPPED_AT, b: 2 } }, 'seed']],
      ],
      [
        'the app seeds, and the body wrote over it',
        (r) => r.sync.seed(),
        { ...STOPPED_AT, b: 2, c: 33 },
        [[2, { '': { ...STOPPED_AT, b: 2, c: 33 } }, 'seed']],
        { c: 33 },
      ],
    ] as readonly (readonly [
      string,
      (r: Scoped) => void,
      Doc,
      readonly Sent[],
      Doc?,
    ])[])
      scenario({
        name: `${kind}: a write waited as the scope stopped, the document kept what was left shown, and ${what}`,
        modes: BOTH,
        meets: 3,
        run: (mode) => {
          const r = keeping(mode, body);
          act(r);
          return { r };
        },
        promises: {
          'the document is right as that ends, and what waited goes out unless that took its place':
            ({ r }) => expectSettled(r, end, [FIRST, ...envs]),
        },
      });

    scenario({
      name: `${kind}: a write waited as the scope stopped, and the document takes only the second set of the calls after it`,
      modes: BOTH,
      meets: 5,
      run: (mode) => {
        const r = scoped(mode);
        // the set back, the try as the call ends, and that of the flush
        stopping(r, kind, () => {
          r.write({ b: 2 });
          r.refuseSets(3);
        });
        r.disarm();
        r.sync.flush();
        return { r };
      },
      promises: {
        'a call tries once, and the next one sets it right': ({ r }) => {
          expect(r.sync.settled()).toBe(false);
          expectSent(r, [FIRST, [2, ...C]]);
          r.sync.flush();
          expectSettled(r, STOPPED_AT, [FIRST, [2, ...C]]);
        },
      },
    });
    scenario({
      name: `${kind}: a write waited as the scope stopped, and the clock flushes in a take-up as the document lets go`,
      modes: BOTH,
      meets: 4,
      run: (mode) => {
        const r = keeping(mode);
        r.write({ d: 4 });
        r.arm('next', () => {
          r.keepsNothing();
          r.sync.flush();
        });
        r.sync.flush();
        return { r };
      },
      promises: {
        'that flush does nothing, and the next one of the app sets it right': ({
          r,
        }) => {
          const envs: Sent[] = [FIRST, [2, ...C], [3, { d: 4 }, 'plain']];
          expectSent(r, envs);
          expect(r.sync.settled()).toBe(false);
          r.sync.flush();
          expectSettled(r, { ...STOPPED_AT, d: 4 }, envs);
        },
      },
    });
    scenario({
      name: `${kind}: a write waited as the scope stopped, and the comparator writes as a later try is refused`,
      modes: BOTH,
      meets: 4,
      run: (mode) => {
        const r = keeping(mode);
        r.write({ d: 4 });
        r.arm('equal', () => r.write({ e: 90 }));
        r.sync.flush();
        return { r };
      },
      promises: {
        'what it wrote is left shown too, and the write of the app goes out without it':
          ({ r }) =>
            expectLeft(
              r,
              { ...STOPPED_AT, b: 2, d: 4, e: 90 },
              { ...STOPPED_AT, d: 4 },
              [FIRST, [2, ...C], [3, { d: 4 }, 'plain']],
            ),
      },
    });
    scenario({
      name: `${kind}: a write waited as the scope stopped, and a watcher writes as a later try holds`,
      modes: BOTH,
      meets: 4,
      run: (mode) => {
        const r = keeping(mode);
        r.keepsNothing();
        r.arm('behind-watcher', () => r.write({ e: 90 }));
        r.sync.flush();
        return { r };
      },
      promises: {
        'nothing is left, and what it wrote is a write of its own': ({ r }) => {
          expect(r.sync.settled()).toBe(true);
          expectSettled(r, { ...STOPPED_AT, e: 90 }, [
            FIRST,
            [2, { c: 3, e: 90 }, 'plain'],
          ]);
        },
      },
    });
    scenario({
      name: `${kind}: a write waited as the scope stopped, and a getter the app wrote writes as a later try reads it`,
      modes: BOTH,
      meets: 4,
      run: (mode) => {
        const r = keeping(mode);
        r.keepsNothing();
        r.source.update((d) => readingAsks(r, { ...d, d: 4 } as Doc, 'd'));
        r.arm('getter', () => r.write({ e: 90 }));
        r.sync.flush();
        r.sync.flush();
        return { r };
      },
      promises: {
        'what it wrote is not set over, and all three go out': ({ r }) => {
          expect(valuesOf(sent(r))).toEqual({ a: 1, c: 3, d: 4, e: 90 });
          expectSettled(r, { ...STOPPED_AT, d: 4, e: 90 }, sent(r));
        },
      },
    });
    for (const isRefused of [false, true])
      for (const times of [1, 2, 3, Infinity])
        scenario({
          name: `${kind}: a write waited as the scope stopped, a later try is ${isRefused ? 'refused' : 'taken'}, and the document cannot be read after it (${times})`,
          modes: BOTH,
          meets: 4 + (isRefused ? 1 : 0),
          run: (mode) => {
            const r = keeping(mode);
            r.keepsNothing();
            r.write({ d: 4 });
            r.arm('equal', () => {
              if (isRefused) r.refuseSets(1);
              r.raiseAt('read', { times });
            });
            thrownBy(() => r.sync.flush());
            r.disarm();
            r.keepsNothing();
            r.sync.flush();
            return { r };
          },
          promises: {
            'what waited and the write of the app go out, and nothing that was left shown':
              ({ r }) => {
                expect(valuesOf(sent(r))).toEqual({ a: 1, c: 3, d: 4 });
                expectSettled(r, { ...STOPPED_AT, d: 4 }, sent(r));
              },
          },
        });
    scenario({
      name: `${kind}: a write waited as the scope stopped, and a checkpoint comes in that lacks what was held`,
      modes: BOTH,
      meets: 3,
      run: (mode) => {
        const r = scoped(mode, { keeps: leftOf({ b: 2 }, { b: 6 }) });
        r.receive(later(1, { f: 51 }));
        stopping(r, kind, () => {
          r.write({ b: 2 });
          r.refuseSets(1);
        });
        r.disarm();
        r.sync.hydrate(checkpoint(BASE, envelope(2, { b: 61 }, { p: 12 })));
        return { r };
      },
      promises: {
        'the document is that of the checkpoint, with what waited on top': ({
          r,
        }) => {
          expect(r.shown()).toEqual({ ...STOPPED_AT, b: 61 });
          expectSentInTheEnd(r, [FIRST, [2, ...C]]);
          expect(r.shown()).toEqual({ ...STOPPED_AT, b: 61 });
        },
      },
    });
    for (const isFlushed of [true, false])
      scenario({
        name: `${kind}: a new record waited as the scope stopped, and the app deletes it ${isFlushed ? 'while the document keeps what is left shown' : 'as the document lets go'}`,
        modes: BOTH,
        meets: 3,
        run: (mode) => {
          const r = scoped(mode, { keeps: leftOf({ b: 2 }, { b: 6 }) });
          r.arm('first-subscriber', () => {
            r.write({ n: { x: 1 } });
            r.raiseAt('next');
          });
          thrownBy(() =>
            r.open(kind, () => {
              r.write({ a: 1 });
              thrownBy(() => r.sync.flush());
              r.write({ b: 2 });
              r.refuseSets(1);
            }),
          );
          r.disarm();
          r.source.update(({ n: _, ...rest }) => rest);
          if (isFlushed) r.sync.flush();
          r.keepsNothing();
          r.sync.flush();
          return { r };
        },
        promises: {
          'it does not come back': ({ r }) => expectSettled(r, HELD, sent(r)),
        },
      });
    scenario({
      name: `${kind}: a write waited as the scope stopped, and the comparator writes at every try`,
      modes: EFFECT,
      meets: 3,
      run: (mode) => {
        const r = keeping(mode);
        let tries = 0;
        let isInside = false;
        r.arm(
          'equal',
          () => {
            if (isInside) return;
            isInside = true;
            tries++;
            r.write({ e: 90 + tries });
            isInside = false;
          },
          { times: 40 },
        );
        r.write({});
        tries = 0;
        TestBed.tick();
        return { r, tries };
      },
      promises: {
        'a tick tries once, and not again because its own try woke it': ({
          tries,
        }) => expect(tries).toBe(1),
      },
    });
    scenario({
      name: `${kind}: a write waited as the scope stopped, and the replica is destroyed`,
      modes: BOTH,
      meets: 3,
      run: (mode) => {
        const r = keeping(mode);
        r.sync.destroy();
        r.keepsNothing();
        r.sync.flush();
        return { r };
      },
      promises: {
        'it is not sent, and the document is set no more': ({ r }) => {
          expect(r.shown()).toEqual({ ...STOPPED_AT, b: 2 });
          expect(r.sync.settled()).toBe(true);
          expectSent(r, [FIRST]);
          expectEnded(r);
        },
      },
    });

    for (const isRefused of [false, true])
      for (const times of [1, Infinity])
        it(`${kind}: a write waits as a scope opened in the body stops, its set back is ${isRefused ? 'refused' : 'taken'}, and any read from there on fails, ${times === 1 ? 'once' : 'to the end of the call'}: it goes out plain, and nothing of the two bodies does`, () => {
          let hits = 0;
          for (let skip = 0; skip < 30; skip++) {
            const r = scoped('driver');
            let armed = 0;
            thrownBy(() =>
              r.open(kind, () => {
                stopping(r, kind, () => {
                  r.write({ b: 2 });
                  if (isRefused) r.refuseSets(1);
                  r.failReads(skip, times);
                  armed = r.met() + (isRefused ? 1 : 0);
                });
                r.write({ d: 4 });
              }),
            );
            if (r.met() > armed) hits++;
            r.readsAgain();
            r.disarm();
            r.sync.flush();
            expectSettled(r, STOPPED_AT, [FIRST, [2, ...C]]);
          }
          expect(hits).toBeGreaterThan(9);
          expect(hits).toBeLessThan(30);
        });

    for (const isRefused of [false, true])
      for (const times of [1, Infinity])
        it(`${kind}: a scope in the body stops with a write waiting, a third one inside it stopped before with another and left something shown, the set back of the second is ${isRefused ? 'refused' : 'taken'}, and any read from there on fails, ${times === 1 ? 'once' : 'to the end of the call'}: both writes go out plain, and nothing of the three bodies does`, () => {
          let hits = 0;
          for (let skip = 0; skip < 60; skip++) {
            const r = scoped('driver');
            let armed = 0;
            const third = (): void => {
              r.write({ d: 4 });
              r.arm('first-subscriber', () => {
                r.write({ c: 3 });
                r.raiseAt('next');
              });
              thrownBy(() => r.sync.flush());
              r.write({ b: 2 });
              r.refuseSets(1);
            };
            const second = (): void => {
              r.write({ a: 1 });
              r.arm('first-subscriber', () => {
                thrownBy(() => r.open(kind, third));
                r.write({ e: 5 });
                r.raiseAt('next');
              });
              thrownBy(() => r.sync.flush());
              r.write({ b: 22 });
              if (isRefused) r.refuseSets(1);
              r.failReads(skip, times);
              armed = r.met() + (isRefused ? 1 : 0);
            };
            thrownBy(() =>
              r.open(kind, () => {
                thrownBy(() => r.open(kind, second));
                r.write({ l: 1 });
              }),
            );
            if (r.met() > armed) hits++;
            r.readsAgain();
            r.disarm();
            r.takesSets();
            r.sync.flush();
            r.sync.flush();
            expect([skip, r.sync.settled(), r.sync.behind()]).toEqual([
              skip,
              true,
              false,
            ]);
            expect([skip, ...sent(r).slice(2)]).toEqual([
              skip,
              [3, { c: 3, e: 5 }, 'plain'],
            ]);
          }
          expect(hits).toBeGreaterThan(9);
          expect(hits).toBeLessThan(60);
        });

    for (const times of [1, 2, 3, 4, 5])
      it(`${kind}: a subscriber opens a scope in the telling of another, it stops with a write waiting, and that write cannot be stamped in that telling either, nor the document be read ${times} times: it goes out plain`, () => {
        for (let skip = 0; skip < 30; skip++) {
          const r = scoped('driver');
          r.arm('first-subscriber', () => {
            thrownBy(() =>
              r.open(kind, () => {
                r.arm('first-subscriber', () => {
                  r.write({ c: 3 });
                  r.raiseAt('next', { times: 2 });
                });
                r.write({ a: 1 });
                thrownBy(() => r.sync.flush());
                r.failReads(skip, times);
              }),
            );
          });
          thrownBy(() =>
            r.open(kind, () => {
              r.write({ d: 4 });
              r.sync.flush();
            }),
          );
          r.disarm();
          r.readsAgain();
          r.sync.flush();
          expectSettled(r, { ...STOPPED_AT, d: 4 }, [
            [1, { d: 4 }, how],
            [2, { a: 1 }, how],
            [3, ...C],
          ]);
        }
      });

    it(`${kind}: a write waits as a scope in a telling stops, the telling around it takes it up, with one that replaces it, and then a third cannot be stamped and any read fails: it does not go out again`, () => {
      for (let skip = 0; skip < 30; skip++) {
        const r = scoped('driver');
        r.arm('first-subscriber', () => {
          stopping(r, kind);
          // told of what waited, and then of what replaced it
          r.arm('first-subscriber', () => {
            r.write({ c: 4 });
            r.arm('first-subscriber', () => {
              r.write({ e: 5 });
              r.raiseAt('next');
              r.failReads(skip, Infinity);
            });
          });
        });
        thrownBy(() =>
          r.open(kind, () => {
            r.write({ d: 4 });
            r.sync.flush();
          }),
        );
        r.disarm();
        r.readsAgain();
        r.sync.flush();
        r.sync.flush();
        expect(sent(r).slice(0, 4)).toEqual([
          [1, { d: 4 }, how],
          [2, { a: 1 }, how],
          [3, ...C],
          [4, { c: 4 }, 'unseen'],
        ]);
        expect([[], [[5, { e: 5 }, 'plain']]]).toContainEqual(sent(r).slice(4));
        expect(r.sync.settled()).toBe(true);
      }
    });

    /** What a subscriber leaves waiting as two scopes stop, one in the telling of the other. */
    const twice = (
      first: (r: Scoped) => void,
      second: (r: Scoped) => void,
      left: Doc = { b: 2 },
      then: (r: Scoped) => void = () => undefined,
    ): Scoped => {
      const r = scoped('driver', { keeps: leftOf({ b: 2 }, { b: 6 }) });
      r.arm('first-subscriber', () => {
        thrownBy(() =>
          r.open(kind, () => {
            r.write({ d: 4 });
            r.arm('first-subscriber', () => {
              first(r);
              r.raiseAt('next');
            });
            thrownBy(() => r.sync.flush());
            r.write(left);
            r.refuseSets(1);
          }),
        );
        second(r);
        r.raiseAt('next');
      });
      thrownBy(() =>
        r.open(kind, () => {
          r.write({ a: 1 });
          thrownBy(() => r.sync.flush());
          r.write({ e: 90 }); // else its set back has nothing to set
          r.refuseSets(1);
        }),
      );
      r.disarm();
      expect(r.sync.settled()).toBe(false);
      then(r);
      r.sync.flush();
      expect(r.sync.settled()).toBe(false);
      r.receive(later(1, { h: 51 }));
      r.keepsNothing();
      r.sync.flush();
      return r;
    };
    it(`${kind}: a write waits as a scope stops, and another that undoes it as the one around it does: neither goes out, and nothing waits any more`, () => {
      const r = twice(
        (one) => one.write({ c: 3 }),
        (one) => one.write({ c: PEERS['c'] }),
      );
      expect(valuesOf(sent(r))).toEqual({ a: 1, d: 4 });
      expectSettled(r, { ...PEERS, a: 1, d: 4, h: 51 }, sent(r));
    });
    it(`${kind}: a subscriber deletes a record that a scope left shown, and that waits: no delete goes out of what nobody holds`, () => {
      const r = twice(
        () => undefined,
        (one) => one.source.update(({ n: _, ...rest }) => rest),
        { n: { x: 1 }, b: 2 },
      );
      expect(valuesOf(sent(r))).toEqual({ a: 1, d: 4 });
      expectSettled(r, { ...PEERS, a: 1, d: 4, h: 51 }, sent(r));
    });

    it(`${kind}: a write waits, the document keeps what is left shown, and a seed raises: it still goes out`, () => {
      const r = keeping('driver');
      r.raiseAt('next');
      expect(thrownBy(() => r.sync.seed())).toBeInstanceOf(ArmedRaise);
      r.sync.flush();
      expect(r.sync.settled()).toBe(false);
      expectSent(r, [FIRST, [2, ...C]]);
      r.keepsNothing();
      r.sync.flush();
      expectSettled(r, STOPPED_AT, [FIRST, [2, ...C]]);
    });

    it(`${kind}: a write waits, the app writes there and elsewhere, and a seed raises once it took those up: the older write does not come after the newer one`, () => {
      const r = twice(
        (one) => one.write({ c: 3, g: 6 }),
        () => undefined,
        { b: 2 },
        (one) => {
          one.write({ c: 5 });
          one.raiseAt('next', { skip: 1 });
          expect(thrownBy(() => one.sync.seed())).toBeInstanceOf(ArmedRaise);
        },
      );
      expect(sent(r).slice(2)).toEqual([
        [3, { c: 5 }, 'plain'],
        [4, { g: 6 }, 'unseen'],
      ]);
      expectSettled(r, { ...PEERS, a: 1, c: 5, d: 4, g: 6, h: 51 }, sent(r));
    });

    for (const times of [1, 2, 3])
      it(`${kind}: a write waits as the innermost of three scopes stops, its set back is refused, it can not be stamped in the next one either, and ${times} reads fail: it goes out once`, () => {
        for (let skip = 0; skip < 30; skip++) {
          const r = scoped('driver');
          const inTelling = (
            values: Doc,
            told: () => void,
            then: () => void = () => undefined,
          ): void => {
            thrownBy(() =>
              r.open(kind, () => {
                r.arm('first-subscriber', told);
                r.write(values);
                thrownBy(() => r.sync.flush());
                then();
              }),
            );
          };
          const waits = (): void => {
            r.write({ c: 3 });
            r.raiseAt('next', { times: 2 });
          };
          const fails = (): void => {
            r.write({ c: 8 });
            r.refuseSets(1);
            r.failReads(skip, times);
          };
          inTelling({ e: 5 }, () =>
            inTelling({ d: 4 }, () => inTelling({ a: 1 }, waits, fails)),
          );
          r.disarm();
          r.readsAgain();
          r.takesSets();
          r.sync.flush();
          r.sync.flush();
          expect([skip, ...sent(r)]).toEqual([
            skip,
            [1, { e: 5 }, how],
            [2, { d: 4 }, how],
            [3, { a: 1 }, how],
            [4, ...C],
          ]);
          expectSettled(r, { ...STOPPED_AT, d: 4, e: 5 }, sent(r));
        }
      });

    it(`${kind}: a write waits, and the app adds a key and puts back what is held elsewhere: the key goes out with nothing it replaces, and the rest is no change`, () => {
      const r = keeping('driver', { e: 90 });
      r.write({ g: 4, e: PEERS['e'] });
      r.sync.flush();
      expect(r.sync.settled()).toBe(false);
      const last = r.heard[0].at(-1);
      expect(last?.ops.map(({ path }) => path)).toEqual([['g']]);
      expect(last?.ops[0]).not.toHaveProperty('prev');
      r.keepsNothing();
      r.sync.flush();
      expectSettled(r, { ...STOPPED_AT, g: 4 }, [
        FIRST,
        [2, ...C],
        [3, { g: 4 }, 'unseen'],
      ]);
    });

    it(`${kind}: the document keeps what is left shown, and the app deletes a record of it that nobody holds: nothing goes out, and a peer's write is taken`, () => {
      const r = keeping('driver', { n: { x: 1 } });
      r.source.update(({ n: _, ...rest }) => rest);
      r.receive(later(1, { h: 51 }));
      expect(r.sync.settled()).toBe(false);
      r.keepsNothing();
      r.sync.flush();
      expectSettled(r, { ...STOPPED_AT, h: 51 }, [FIRST, [2, ...C]]);
    });

    for (const writes of [false, true])
      it(`${kind}: a write waits that cannot be stamped, there is no driver${writes ? ', and the app writes' : ''}: no tick wakes the next one`, () => {
        const r = keeping('effect');
        if (writes) r.write({ d: 4 });
        r.raiseAt('next', { times: Infinity });
        const raises: number[] = [];
        for (let i = 0; i < 6; i++) {
          thrownBy(() => TestBed.tick());
          raises.push(r.raises.length);
        }
        expect(new Set(raises).size).toBe(1);
        r.disarm();
        r.sync.flush();
        expectSent(r, [
          FIRST,
          [2, ...C],
          ...(writes ? [[3, { d: 4 }, 'plain'] as Sent] : []),
        ]);
      });

    it(`${kind}: a write waits, the document keeps what is left shown, and there is no driver: the next tick sends it`, () => {
      const r = keeping('effect');
      TestBed.tick();
      expectSent(r, [FIRST, [2, ...C]]);
      expect(r.sync.settled()).toBe(false);
    });

    for (const waits of [false, true])
      for (const writes of [false, true])
        it(`${kind}: ${waits ? 'a write waits, ' : ''}${writes ? 'the app writes, ' : ''}and one read of the call that sets the document right fails: the next one knows that it is right`, () => {
          for (let skip = 0; skip < 20; skip++) {
            const r = scoped('driver');
            const fails = (): void => {
              r.write({ b: 2 });
              r.refuseSets(2);
            };
            if (waits) stopping(r, kind, fails);
            else
              thrownBy(() =>
                r.open(kind, () => {
                  r.raiseAt('next');
                  fails();
                }),
              );
            r.disarm();
            expect(r.sync.settled()).toBe(false);
            if (writes) r.write({ d: 4 });
            r.failReads(skip, 1);
            thrownBy(() => r.sync.flush());
            r.readsAgain();
            r.takesSets();
            r.sync.flush();
            r.sync.flush();
            expect([skip, r.sync.settled()]).toEqual([skip, true]);
            const end = {
              ...(waits ? STOPPED_AT : PEERS),
              ...(writes ? { d: 4 } : {}),
            };
            expectSettled(r, end, sent(r));
          }
        });

    for (const arrays of ['unit', 'index'] as const)
      for (const [what, from, waiting, op] of [
        [
          'a peer sets the record it lies in',
          { x: 0, y: 0 },
          { x: 3, y: 0 },
          { kind: 'set', path: ['c'], next: { x: 7, y: 7 } },
        ],
        [
          'a peer writes beside it in the record',
          { x: 0, y: 0 },
          { x: 3, y: 0 },
          { kind: 'set', path: ['c', 'y'], next: 7 },
        ],
        [
          'a peer writes in the record that waits, which nothing shows yet',
          0,
          { x: 3, y: 4 },
          { kind: 'set', path: ['c', 'y'], next: 7 },
        ],
        [
          'a peer writes another item',
          [0, 0],
          [3, 0],
          { kind: 'set', path: ['c', 1], next: 7 },
        ],
        [
          'a peer writes an item, and the array got longer',
          [0],
          [3, 4],
          { kind: 'set', path: ['c', 0], next: 7 },
        ],
        [
          'a peer clears another path, and the document is made anew',
          0,
          3,
          { kind: 'clear', path: ['d'] },
        ],
      ] as readonly (readonly [string, unknown, unknown, StoreOp])[])
        it(`${kind}: a write waits over a seed, arrays by ${arrays}, and ${what}: the end is that of a set back that held`, () => {
          const end = (isLate: boolean): Doc => {
            const start = { a: 0, b: 0, c: from, d: 0 };
            const q = replica('driver', { origin: 'q', start, arrays });
            q.sync.seed();
            q.emit({ d: 1 });
            // from here on the peer stamps later than the replica does
            q.receive(envelope(1, { z: 1 }, { p: 5000, origin: 'x' }));
            q.sync.emitOps([op]);
            const r = replica('driver', { start, arrays });
            const frontier = r.sync.captureFrontier();
            const [seed, first, last] = q.heard[0];
            r.receive(seed);
            r.receive(first);
            r.arm('first-subscriber', () => {
              r.write({ c: waiting });
              r.raiseAt('next');
            });
            const body = (): void => {
              r.write({ a: 1 });
              thrownBy(() => r.sync.flush());
              r.write({ b: 8 });
              if (isLate) r.refuseSets(3);
            };
            thrownBy(() =>
              kind === 'override'
                ? r.sync.override(body)
                : r.sync.commitScope(frontier, body),
            );
            expect(r.sync.settled()).toBe(!isLate);
            r.receive(last);
            r.takesSets();
            r.sync.flush();
            r.sync.flush();
            expect(r.sync.settled()).toBe(true);
            expect(r.sync.snapshot().root).toEqual(r.shown());
            expect(
              peerWith([...r.taken(), ...r.heard[0]], start).shown(),
            ).toEqual(r.shown());
            return r.shown();
          };
          expect(end(true)).toEqual(end(false));
        });

    scenario({
      name: `${kind}: the document keeps two writes of the body, and the app writes over one of them`,
      modes: BOTH,
      meets: 2,
      run: (mode) => {
        const r = scoped(mode, { keeps: leftOf({ b: 2 }, { b: 6 }) });
        thrownBy(() =>
          r.open(kind, () => {
            r.write({ a: 73, b: 2 });
            r.raiseAt('next');
            r.refuseSets(1);
          }),
        );
        r.disarm();
        r.write({ a: 4 });
        r.sync.flush();
        return { r };
      },
      promises: {
        'what it replaces is what the registers held, there and in a checkpoint':
          ({ r }) => {
            expect(r.heard[0].at(-1)?.ops).toMatchObject([
              { path: ['a'], prev: PEERS['a'], next: 4 },
            ]);
            expect(JSON.stringify(r.sync.snapshot())).not.toContain('73');
          },
      },
    });
  }
  for (const { kind } of SCOPES)
    for (const isOnce of [true, false])
      leaves({
        name: `${kind}: the document cannot be read from its set back to the end of the call, the body's write stays shown, and a value of the app raises ${isOnce ? 'once ' : ''}as the two are compared`,
        meets: 4,
        modes: BOTH,
        run: (mode, opt) => {
          const r = scoped(mode, opt);
          thrownBy(() =>
            r.open(kind, () => {
              r.write({ a: 1 });
              r.arm('next', () => {
                r.arm('equal', () => {
                  r.refuseSets(1);
                  r.raiseAt('read', { times: Infinity });
                });
                throw new ArmedRaise('the clock raised');
              });
            }),
          );
          r.disarm();
          r.source.update((d) => readingAsks(r, { ...d, c: 30 }, 'c'));
          r.raiseAt('getter', { times: isOnce ? 1 : Infinity });
          const threw = thrownBy(() => r.sync.flush());
          return { r, threw, first: sent(r) };
        },
        promises: {
          [isOnce
            ? 'the try that opens the flush raises it, which nobody hears, and the flush sends only the write of the app'
            : 'that flush throws the raise and sends nothing']: ({
            threw,
            first,
          }) => {
            if (isOnce) {
              expect(threw).toBeUndefined();
              expect(first).toEqual([[1, { c: 30 }, 'plain']]);
              return;
            }
            expect((threw as Error).message).toBe('getter raised');
            expect(first).toEqual([]);
          },
        },
        shown: { ...PEERS, a: 1, c: 30 },
        sent: [[1, { c: 30 }, 'plain']],
        owed: { ...PEERS, c: 30 },
        late: 'maybe',
      });

  // whichever read of a call it is that raises, once or for the rest of the call
  describe('the document cannot be read at one point of a call', () => {
    const X = new ArmedRaise('the body raised');
    const CALLS: readonly (readonly [
      string,
      (r: Scoped, fails: () => void) => void,
      Doc,
      /** Where what a read raised is the first raise of the call that its body did not catch. */
      ((kind: Kind, times: number) => boolean)?,
    ])[] = [
      [
        'the body raises',
        (r, fails) => {
          r.write({ a: 1 });
          fails();
          throw X;
        },
        { a: 1 },
      ],
      [
        'the clock writes in the closing take-up',
        (r, fails) => {
          r.write({ a: 1 });
          r.arm('next', () => {
            r.write({ d: 4 });
            fails();
          });
        },
        {},
      ],
      [
        'the clock writes in the closing take-up, and the set back is refused',
        (r, fails) => {
          r.write({ a: 1 });
          r.arm('next', () => {
            r.write({ d: 4 });
            r.refuseSets(1);
            fails();
          });
        },
        {},
      ],
      [
        'the clock writes in a flush of the body',
        (r, fails) => {
          r.write({ a: 1 });
          r.arm('next', () => {
            r.write({ d: 4 });
            fails();
          });
          thrownBy(() => r.sync.flush());
        },
        {},
        // whether the clock wrote stays open, and the read the scope closes with raises too
        (_, times) => times > 1,
      ],
      [
        'a watcher writes once a write of the body is taken up',
        (r, fails) => {
          r.write({ a: 1 });
          r.arm('next', () =>
            r.arm('behind-watcher', () => {
              r.write({ d: 4 });
              fails();
            }),
          );
        },
        { a: 1 },
        // a commit sets the document in that take-up, and reads it back
        (kind) => kind === 'commitScope',
      ],
      [
        'a subscriber opens a scope as the body tells, and its set back is refused',
        (r, fails) => {
          r.write({ a: 1 });
          r.arm('first-subscriber', () =>
            thrownBy(() =>
              r.sync.override(() => {
                r.write({ c: 3 });
                r.arm('next', () => {
                  r.write({ d: 4 });
                  r.refuseSets(1);
                  fails();
                });
              }),
            ),
          );
          thrownBy(() => r.sync.flush());
        },
        { a: 1 },
      ],
    ];
    for (const { kind, how } of SCOPES)
      for (const [name, body, taken, mayBeRead] of CALLS)
        for (const times of [1, Infinity])
          it(`${kind}: ${name}, ${times === 1 ? 'once' : 'for the rest of the call'}: only what the replica took goes out, the document shows no more than that, and the call throws what was raised first`, () => {
            let reached = 0;
            for (let skip = 0; skip < 60; skip++) {
              const r = scoped('driver');
              let failed = false;
              let inner: unknown;
              const outer = thrownBy(() =>
                r.open(kind, () => {
                  inner = thrownBy(() =>
                    r.open(kind, () =>
                      body(r, () => {
                        failed = true;
                        r.failReads(skip, times);
                      }),
                    ),
                  );
                  r.readsAgain();
                  r.write({ b: 2 });
                }),
              );
              r.readsAgain();
              r.disarm();
              expect(failed).toBe(true);
              expect(inner).toBeInstanceOf(Error);
              if (inner instanceof ArmedRaise && !mayBeRead?.(kind, times))
                expect(inner).toBe(X);
              // the scope around may have stopped, or gone on
              expect([undefined, inner]).toContain(outer);
              r.sync.flush();
              r.sync.flush();
              for (const [, values, was] of sent(r)) {
                expect(was).toBe(how);
                for (const [key, value] of Object.entries(values))
                  expect([{ [key]: value }]).toEqual([
                    key === 'b' ? { b: 2 } : { [key]: taken[key] },
                  ]);
              }
              expect(r.sync.behind()).toBe(false);
              expect(r.sync.settled()).toBe(true);
              expect(peerWith([...r.taken(), ...r.heard[0]]).shown()).toEqual(
                r.shown(),
              );
              reached = skip;
            }
            expect(reached).toBe(59);
          });
  });
});

describe('rule 7 in a scope: a seed clears the floors', () => {
  for (const { kind } of SCOPES)
    scenario({
      name: `${kind}: a seed in the body, after a bumped write`,
      modes: BOTH,
      unarmed: true,
      run: (mode) => {
        const r = scoped(mode);
        r.sync.override(() => r.write({ a: 1 }));
        expect(r.sync.floors()).toEqual([{ path: ['a'], epoch: 1 }]);
        r.open(kind, () => r.sync.seed());
        return { r };
      },
      promises: {
        'no floor is left': ({ r }) => expect(r.sync.floors()).toEqual([]),
        'the next plain write of that path goes out at epoch 0': ({ r }) => {
          r.write({ a: 2 });
          r.sync.flush();
          expect(r.heard[0].at(-1)?.ops.map((op) => op.epoch)).toEqual([0]);
        },
      },
      rests: true,
    });
});

describe('a hook that stops the scope of the receive it was called by', () => {
  const FAR = envelope(3, { a: 90 }, { p: 30 });
  for (const { kind } of SCOPES)
    for (const [what, before, after, a] of [
      ['stops the scope', () => undefined, () => undefined, PEERS['a']],
      [
        'takes the envelope itself and stops the scope',
        (r) => r.receive(FAR),
        () => undefined,
        90,
      ],
      [
        'stops the scope and destroys the replica',
        () => undefined,
        (r) => r.sync.destroy(),
        PEERS['a'],
      ],
    ] as readonly (readonly [
      string,
      (r: Scoped) => void,
      (r: Scoped) => void,
      unknown,
    ])[]) {
      const ends = what.endsWith('destroys the replica');
      scenario({
        name: `${kind}: a receive finds a gap, and the hook ${what}`,
        meets: 2,
        modes: BOTH,
        run: (mode) => {
          const r = scoped(mode);
          let stop: unknown;
          let raised: unknown;
          r.arm('gap-hook', () => {
            before(r);
            r.write({ b: 2 });
            r.arm('next', () => r.write({ d: 4 }));
            stop = thrownBy(() => r.sync.flush());
            r.write({ c: 3 });
            after(r);
          });
          const threw = thrownBy(() =>
            r.open(kind, () => {
              raised = thrownBy(() => r.receive(FAR));
            }),
          );
          return { r, stop, raised, threw };
        },
        promises: {
          [ends
            ? 'the receive returns, and the call throws the raise that stopped it'
            : 'the receive and the call throw the raise that stopped it']: ({
            stop,
            raised,
            threw,
          }) => {
            expectOwnError(stop);
            expect(raised).toBe(ends ? undefined : stop);
            expect(threw).toBe(stop);
          },
          'the receive takes nothing, and what the hook wrote is never sent': ({
            r,
          }) => {
            expect(r.shown()).toEqual({ ...PEERS, a, ...(ends && { c: 3 }) });
            expect(r.sync.watermark()).toEqual({ q: a === 90 ? 3 : 1 });
            expectSentInTheEnd(r, []);
          },
        },
        ...(ends ? {} : { rests: true }),
      });
    }
});

describe('code that runs while an envelope, a checkpoint or an op is read', () => {
  const env = later(1, { e: 51 });
  const op = { kind: 'set', path: ['e'], next: 51 } as const;
  for (const [what, call] of [
    [
      'the origin of an envelope',
      (r) => r.receive(readingAsks(r, env, 'origin')),
    ],
    [
      'the origin of an own envelope that comes back',
      (r) => r.sync.receive(readingAsks(r, { ...env, origin: 'me' }, 'origin')),
    ],
    [
      'the protocol of an envelope that is dropped',
      (r) => r.receive(readingAsks(r, { ...env, proto: 1 }, 'proto')),
    ],
    [
      'the path of an op',
      (r) => r.receive({ ...env, ops: [readingAsks(r, env.ops[0], 'path')] }),
    ],
    [
      'the protocol of a checkpoint',
      (r) => r.sync.hydrate(readingAsks(r, checkpoint(BASE, env), 'proto')),
    ],
    [
      'the registers of a checkpoint',
      (r) => r.sync.hydrate(readingAsks(r, checkpoint(BASE, env), 'registers')),
    ],
    [
      'the version of an envelope',
      (r) => r.receive(readingAsks(r, env, 'version')),
    ],
    [
      'the options of emitOps',
      (r) => r.sync.emitOps([op], readingAsks(r, { bump: false }, 'bump')),
    ],
    [
      'the path of an op handed to emitOps',
      (r) => r.sync.emitOps([readingAsks(r, op, 'path')]),
    ],
  ] as readonly (readonly [string, (r: Scoped) => void])[])
    for (const { kind, how } of SCOPES)
      scenario({
        name: `${kind}: a getter on ${what} writes the document`,
        modes: BOTH,
        run: (mode) => {
          const r = scoped(mode);
          r.arm('getter', () => r.write({ d: 4 }));
          const looks: unknown[] = [];
          let raised: unknown;
          const threw = thrownBy(() =>
            r.open(kind, () => {
              r.write({ a: 1 });
              looks.push(state(r));
              raised = thrownBy(() => call(r));
              looks.push(state(r));
              r.write({ b: 2 });
            }),
          );
          return { r, looks, raised, threw };
        },
        promises: {
          "the call raises an error of the replica's own, and the scope is not stopped":
            ({ raised, threw }) => {
              expectOwnError(raised);
              expect(threw).toBeUndefined();
            },
          "the call did not happen: only the getter's write goes back, and the body's is still pending":
            ({ looks }) => {
              expect(looks[1]).toEqual(looks[0]);
              expect(looks[1]).toMatchObject({
                shown: { ...PEERS, a: 1 },
                behind: true,
              });
            },
          "its write is never sent, and the body's go out as one write under the conditions":
            ({ r }) => expectSentInTheEnd(r, [[1, { a: 1, b: 2 }, how]]),
        },
        rests: true,
      });

  // a value is read once the call has taken the body's write up, which then goes out on its own
  for (const [what, call] of [
    [
      'an op of an envelope',
      (r) =>
        r.receive({
          ...env,
          ops: [readingAsks(r, { ...op, cites: [], epoch: 0 }, 'next')],
        }),
    ],
    [
      'an op handed to emitOps',
      (r) => r.sync.emitOps([readingAsks(r, op, 'next')]),
    ],
  ] as readonly (readonly [string, (r: Scoped) => void])[])
    for (const { kind, how } of SCOPES)
      scenario({
        name: `${kind}: a getter on the value of ${what} writes the document`,
        modes: BOTH,
        run: (mode) => {
          const r = scoped(mode);
          r.arm('getter', () => r.write({ d: 4 }));
          let raised: unknown;
          let shown: Doc = {};
          const threw = thrownBy(() =>
            r.open(kind, () => {
              r.write({ a: 1 });
              raised = thrownBy(() => call(r));
              shown = r.shown();
              r.write({ b: 2 });
            }),
          );
          return { r, raised, shown, threw };
        },
        promises: {
          "the call raises an error of the replica's own, and the scope is not stopped":
            ({ raised, threw }) => {
              expectOwnError(raised);
              expect(threw).toBeUndefined();
            },
          "the call did not happen: only the getter's write goes back": ({
            r,
            shown,
          }) => {
            expect(shown).toEqual({ ...PEERS, a: 1 });
            expect(r.sync.liveAt(['e']).map((w) => w.origin)).toEqual(['q']);
          },
          "its write is never sent, and the body's go out under the conditions":
            ({ r }) =>
              expectSentInTheEnd(r, [
                [1, { a: 1 }, how],
                [2, { b: 2 }, how],
              ]),
        },
        rests: true,
      });
});

it('every line of `RED` names a promise of a scenario', () => {
  expect([...RED].filter((name) => !named.has(name))).toEqual([]);
});
