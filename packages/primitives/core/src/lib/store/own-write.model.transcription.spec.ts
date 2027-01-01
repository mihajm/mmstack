import { signal, untracked, type WritableSignal } from '@angular/core';
import { createWatch, SIGNAL } from '@angular/core/primitives/signals';
import { TestBed } from '@angular/core/testing';
import { describe, expect, it, vi } from 'vitest';
import { compareHlc, createHlcClock, type Hlc } from './hlc';
import {
  defaultFold,
  OP_PROTO_VERSION,
  opSync,
  type DotFrontier,
  type FoldPolicyEntry,
  type OpEnvelope,
  type OpSync,
  type OpSyncCheckpoint,
  validateEnvelope,
} from './op-sync';
import { structEq } from './predicates';
import { store } from './store';

// The rules of `own-write.model.spec.ts`, pointed at the real `opSync`: a replica with no scope
// open. Rule numbers are that file's.
//
//   1  a take-up is whole or not at all; the numbers run out; a set that is not installed
//   2  a take-up that raised is tried again by the next flush, and not before
//   3  while an own write cannot be taken up, nothing else is
//   4  every subscriber hears a write once, and no raise is dropped
//   5  its last paragraph: an emission and a seed tell last
//   7  a seed is whole or not at all
//   8  a restored tail is one step, and a restore that failed ends the replica
//   9  destroy tells all of what is queued, and then throws
//  10  what a call that raised could not take back is owed: it is never sent, and every later call
//      begins with one more try to set the document right
//
// The block on what a call is handed rests on no rule of that file, where every handed value is
// plain: the store reads each field of the head of an envelope, and the option of an emission, once.
//
// A scenario is a setup with one call under test, and one test per promise about what a caller can
// see after it. `RED` lists the promises the store does not keep yet: each runs under `it.fails`,
// so the file is green while the defect stands and turns red when it is fixed. Fixing one means
// removing its line from `RED`. As `it.fails` takes any failure for the one it means, each scenario
// also has a plain test that what it arms was met.
//
// "At rest" is what the model asks at the end (its checks W8 and W9): after one flush in which
// nothing raises, nothing is pending or queued, and a peer that was handed the same envelopes shows
// the same document.
//
// NON-COVERAGE: everything the model lists, and here also
// - scopes: `override` and `commitScope` are only called where they must be refused or do nothing,
//   around a set that the document refuses after its `equal` wrote, and in the block of rule 10. The
//   companion file of a replica with a scope open has the rest
// - an `equal` that answers otherwise when it is asked again
// - whether a call made on a replica that has ended raises
// - a write that is pending when the replica is destroyed or when a restore fails
// - `settle` and `adopt`, arrays and nested paths but for one of each in the block of rule 10,
//   deletes, merge policies and every transport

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
  | 'document-watcher'
  | 'behind-watcher'
  | 'first-subscriber'
  | 'second-subscriber'
  | 'getter'
  | 'gap-hook'
  | 'reject-hook';

const DRIVER: readonly Mode[] = ['driver'];
const EFFECT: readonly Mode[] = ['effect'];
const BOTH: readonly Mode[] = ['driver', 'effect'];

const HIGH = Number.MAX_SAFE_INTEGER;
const START = (): Doc => ({ a: 0, b: 0, c: 0 });

/** "scenario · promise", with the mode before it when only that mode is red. */
const RED: ReadonlySet<string> = new Set<string>([]);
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
  /** The caller keeps the floors: `emissionFloor` is given, and `floors()` is empty. */
  readonly callerFloors?: boolean;
  /** Two documents that differ and that the document's comparator calls equal. */
  readonly same?: (a: Doc, b: Doc) => boolean;
  readonly arrays?: 'unit' | 'index';
};

function replica(mode: Mode, opt: Options = {}) {
  let due: {
    place: Place;
    skip: number;
    times: number;
    act: (told?: OpEnvelope) => void;
  } | null = null;
  let met = 0;
  let same = opt.same;
  let refusing = 0;
  let failing = 0;
  let later = { between: 0, times: 0 };
  let sets = 0;
  const raises: ArmedRaise[] = [];
  const asked: Partial<Record<Place, number>> = {};
  const reach = (place: Place, told?: OpEnvelope): void => {
    asked[place] = (asked[place] ?? 0) + 1;
    if (due?.place !== place) return;
    if (due.skip-- > 0) return;
    const { act } = due;
    if (--due.times <= 0) due = null;
    met++;
    act(told);
  };

  const source = signal<Doc>(opt.start ?? START(), {
    equal: (a, b) => {
      reach('equal');
      if (Object.is(a, b)) return true;
      if (refusing > 0) refusing--;
      else if (!same?.(a, b)) return false;
      met++;
      return true;
    },
  });
  /** The source as the replica is given it: a read may raise, and its sets are counted. */
  const document = Object.assign(
    () => {
      if (failing > 0) {
        failing--;
        met++;
        throw new ArmedRaise('the document cannot be read');
      }
      if (later.times > 0 && later.between-- <= 1) {
        failing = later.times;
        later.times = 0;
      }
      return source();
    },
    source,
    {
      set: (next: Doc): void => {
        sets++;
        source.set(next);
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
      onReject: (env, reason) => {
        rejected.push(env.version);
        reasons.push(reason);
        reach('reject-hook', env);
      },
      ...(opt.callerFloors
        ? {
            emissionFloor: () => {
              reach('floor');
              return 0;
            },
          }
        : {}),
    });
  /** The versions `onReject` was called with, in order. */
  const rejected: number[] = [];
  const reasons: string[] = [];
  const sync = mode === 'driver' ? make() : TestBed.runInInjectionContext(make);
  if (mode === 'effect') TestBed.tick();

  const heard: readonly [OpEnvelope[], OpEnvelope[]] = [[], []];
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
    rejected,
    reasons,
    reach,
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
    /** From here on the comparator calls these two equal as well. */
    callsEqual: (these: Options['same']): void => {
      same = these;
    },
    /** The next `times` sets of another object are not installed: they are called equal. */
    refuseSets: (times: number): void => {
      refusing = times;
    },
    /** The next `times` reads of the document by the replica raise, and after `between` more so do `then`. */
    failReads: (times: number, between = 0, then = 0): void => {
      failing = times;
      later = { between, times: then };
    },
    readsAgain: (): void => {
      failing = 0;
      later.times = 0;
    },
    /** How often the replica has set the document. */
    sets: (): number => sets,
    met: (): number => met,
    asked: (place: Place): number => asked[place] ?? 0,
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
const expectTold = (r: Replica, envs: readonly [number, Doc][]): void => {
  expect([told(r, 0), told(r, 1)]).toEqual([envs, envs]);
};
const live = (r: Replica, key: string): unknown[] =>
  r.sync.liveAt([key]).map((s) => [s.origin, s.value]);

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
  /** `held()` before that call. */
  readonly before?: ReturnType<Replica['held']>;
};

const named = new Set<string>();
function scenario<X extends Ran>(s: {
  readonly name: string;
  readonly modes?: readonly Mode[];
  readonly run: (mode: Mode) => X;
  readonly promises: Readonly<Record<string, (x: X, mode: Mode) => void>>;
  /** Nothing is armed: the scenario has no raise or act that must be met. */
  readonly unarmed?: true;
  /** The replica lives, so it must come to rest. */
  readonly rests?: true;
}): void {
  const { rests } = s;
  const promises: typeof s.promises = rests
    ? {
        ...s.promises,
        'one clean flush later it is at rest': (x) => expectAtRest(x.r),
      }
    : s.promises;
  describe(s.name, () => {
    for (const mode of s.modes ?? DRIVER) {
      if (!s.unarmed)
        it(`${mode} · what is armed is met`, () => {
          expect(s.run(mode).r.met()).toBeGreaterThan(0);
        });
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

/**
 * `of`, whose `key` is read through a getter that is asked code. Read again, it answers `later` when
 * that is given.
 */
const readingAsks = <X extends object, K extends keyof X>(
  r: Replica,
  of: X,
  key: K,
  ...later: readonly X[K][]
): X => {
  const answers = [of[key], ...later];
  return Object.defineProperty({ ...of }, key, {
    enumerable: true,
    get: () => {
      r.reach('getter');
      return answers.length > 1 ? answers.shift() : answers[0];
    },
  });
};

/** An added plain record, so the diff asks `added`; `a` is a path with a fold of its own. */
const EDIT: Doc = { a: 1, box: { x: 1 } };

/** A peer's write at a high epoch: an own write on top of it raises the replica's own floor. */
const HIGHER = envelope(1, { a: 5 }, { p: 10, epoch: 4 });

const BEFORE_THE_NUMBER: readonly (readonly [string, Place, number])[] = [
  ['the rule for an added record', 'added', 0],
  ["the caller's floor", 'floor', 0],
  ['the clock', 'next', 0],
  ['the fold', 'fold', 0],
  ['the fold, asked a second time about a lone write,', 'fold', 1],
];

/** Two own writes that wait to be told: `a` as version 1, `b` as version 2. */
const queueTwo = (r: Replica): void => {
  r.write({ a: 1 });
  r.receive(envelope(1, { c: 1 }, { p: 1 }));
  r.write({ b: 1 });
  r.receive(envelope(2, { c: 2 }, { p: 2 }));
  expect(told(r, 0)).toEqual([]);
};
const TWO: readonly [number, Doc][] = [
  [1, { a: 1 }],
  [2, { b: 1 }],
];

describe('rule 1: a take-up is whole or not at all', () => {
  for (const [who, place, skip] of BEFORE_THE_NUMBER)
    scenario({
      name: `${who} raises as an edit is taken up`,
      modes: BOTH,
      run: (mode) => {
        const r = replica(mode, { callerFloors: place === 'floor' });
        r.receive(HIGHER);
        r.write(EDIT);
        const before = r.held();
        const stamp = r.sync.lastStamp();
        r.raiseAt(place, { skip });
        return { r, before, stamp, threw: thrownBy(() => r.sync.flush()) };
      },
      promises: {
        'the call throws that raise': ({ r, threw }) =>
          expect(threw).toBe(r.raises[0]),
        'the edit is shown and still pending': ({ r }) => {
          expect(r.shown()).toEqual({ ...START(), ...EDIT });
          expect(r.sync.behind()).toBe(true);
        },
        'the registers, the floors and the numbers are as before': ({
          r,
          before,
        }) => expect(r.held()).toEqual(before),
        'the last stamp is as before': ({ r, stamp }) =>
          expect(r.sync.lastStamp()).toEqual(stamp),
        'nobody is told': ({ r }) => expectTold(r, []),
        'the next flush sends it, as the next version': ({ r }) => {
          r.sync.flush();
          expectTold(r, [[1, EDIT]]);
        },
      },
      rests: true,
    });

  scenario({
    name: 'the clock raises in a flush, and an older write waits to be told',
    modes: EFFECT,
    run: (mode) => {
      const r = replica(mode);
      r.write({ a: 1 });
      r.receive(envelope(1, { c: 1 }, { p: 1 }));
      r.write({ b: 1 });
      r.raiseAt('next');
      return { r, threw: thrownBy(() => r.sync.flush()) };
    },
    promises: {
      'the flush tells the older write and throws the raise': ({
        r,
        threw,
      }) => {
        expectTold(r, [[1, { a: 1 }]]);
        expect(threw).toBe(r.raises[0]);
      },
      'the next flush sends the newer one': ({ r }) => {
        r.sync.flush();
        expectTold(r, TWO);
      },
    },
    rests: true,
  });

  for (const [who, place] of [
    ['the clock', 'next'],
    ['the fold', 'fold'],
    ["the document's comparator", 'equal'],
  ] as const)
    scenario({
      name: `${who} raises in an emission`,
      modes: BOTH,
      run: (mode) => {
        const r = replica(mode);
        r.receive(HIGHER);
        const before = r.held();
        const stamp = r.sync.lastStamp();
        r.raiseAt(place);
        return { r, before, stamp, threw: thrownBy(() => r.emit({ a: 1 })) };
      },
      promises: {
        'the call throws that raise': ({ r, threw }) =>
          expect(threw).toBe(r.raises[0]),
        'the value is neither shown nor held': ({ r, before }) => {
          expect(r.shown()).toEqual({ ...START(), a: 5 });
          expect(r.held()).toEqual(before);
        },
        'the last stamp is as before': ({ r, stamp }) =>
          expect(r.sync.lastStamp()).toEqual(stamp),
        'nothing is sent, then or by a later flush': ({ r }) => {
          r.sync.flush();
          expectTold(r, []);
        },
      },
      rests: true,
    });

  // from the number on the write is taken up, so the raise is late
  const LATE: readonly {
    readonly name: string;
    readonly place: Place;
    readonly prior?: (r: Replica) => void;
    readonly call: (r: Replica) => void;
    readonly sends: readonly [number, Doc][];
  }[] = [
    {
      name: 'a watcher of `behind` raises as the baseline moves past an edit',
      place: 'behind-watcher',
      prior: (r) => r.write({ a: 1 }),
      call: (r) => r.sync.flush(),
      sends: [[1, { a: 1 }]],
    },
    {
      name: 'a watcher of `behind` raises as a seed is queued',
      place: 'behind-watcher',
      call: (r) => r.sync.seed(),
      sends: [[1, { '': START() }]],
    },
    {
      name: 'a watcher of `behind` raises as an emission that changes no value is queued',
      place: 'behind-watcher',
      prior: (r) => {
        r.write({ a: 1 });
        r.sync.flush();
      },
      call: (r) => r.emit({ a: 1 }),
      sends: [
        [1, { a: 1 }],
        [2, { a: 1 }],
      ],
    },
    {
      name: 'a watcher of the document raises as an emission is set',
      place: 'document-watcher',
      call: (r) => r.emit({ a: 1 }),
      sends: [[1, { a: 1 }]],
    },
  ];
  for (const late of LATE)
    scenario({
      name: late.name,
      modes: BOTH,
      run: (mode) => {
        const r = replica(mode);
        late.prior?.(r);
        const heardBefore = told(r, 0);
        r.raiseAt(late.place);
        return { r, heardBefore, threw: thrownBy(() => late.call(r)) };
      },
      promises: {
        'the call throws that raise': ({ r, threw }) =>
          expect(threw).toBe(r.raises[0]),
        'the write is held under its number, and the call told nobody': ({
          r,
          heardBefore,
        }) => {
          const [version] = late.sends[late.sends.length - 1];
          expect(r.sync.watermark()).toEqual({ me: version });
          expect(r.held().registers).toHaveLength(1);
          expect(r.held().registers[0].siblings).toHaveLength(1);
          expectTold(r, heardBefore);
        },
        'the next flush tells it, once': ({ r }) => {
          r.sync.flush();
          r.sync.flush();
          expectTold(r, late.sends);
        },
        'the next tick tells it without a driver': ({ r }, mode) => {
          if (mode === 'driver') r.sync.flush();
          else TestBed.tick();
          expectTold(r, late.sends);
        },
      },
      rests: true,
    });
});

describe('rule 1: the numbers run out', () => {
  /** One version is left; `a` takes it. */
  const spent = (): Replica => {
    const r = replica('driver');
    r.sync.restore([], HIGH - 1);
    r.write({ a: 1 });
    r.sync.flush();
    return r;
  };

  scenario({
    name: 'one version is left',
    unarmed: true,
    run: () => ({ r: spent() }),
    promises: {
      'the next write takes it': ({ r }) => expectTold(r, [[HIGH, { a: 1 }]]),
    },
    rests: true,
  });

  scenario({
    name: 'an edit finds no version left',
    unarmed: true,
    run: () => {
      const r = spent();
      r.write({ b: 1 });
      const before = r.held();
      const stamp = r.sync.lastStamp();
      return { r, before, stamp, threw: thrownBy(() => r.sync.flush()) };
    },
    promises: {
      'the flush raises': ({ threw }) => expectOwnError(threw),
      'nothing is written': ({ r, before, stamp }) => {
        expect(r.held()).toEqual(before);
        expect(r.sync.lastStamp()).toEqual(stamp);
      },
      'the edit is shown and still pending': ({ r }) => {
        expect(r.shown()).toEqual({ ...START(), a: 1, b: 1 });
        expect(r.sync.behind()).toBe(true);
      },
      'no two own envelopes carry one version': ({ r }) => {
        r.write({ c: 1 });
        thrownBy(() => r.sync.flush());
        thrownBy(() => r.emit({ a: 2 }));
        const versions = r.heard[0].map((env) => env.version);
        expect(new Set(versions).size).toBe(versions.length);
      },
    },
  });

  scenario({
    name: 'an emission finds no version left',
    unarmed: true,
    run: () => {
      const r = spent();
      const before = r.held();
      return { r, before, threw: thrownBy(() => r.emit({ b: 1 })) };
    },
    promises: {
      'the call raises': ({ threw }) => expectOwnError(threw),
      'the value is neither shown nor held': ({ r, before }) => {
        expect(r.shown()).toEqual({ ...START(), a: 1 });
        expect(r.held()).toEqual(before);
      },
      'nothing is sent, then or by a later flush': ({ r }) => {
        r.sync.flush();
        expectTold(r, [[HIGH, { a: 1 }]]);
      },
    },
    rests: true,
  });

  // rules 1 and 7: a seed that finds no next version resets nothing
  scenario({
    name: 'a seed finds no version left',
    unarmed: true,
    run: () => {
      const r = spent();
      const before = r.held();
      return { r, before, threw: thrownBy(() => r.sync.seed()) };
    },
    promises: {
      'the call raises': ({ threw }) => expectOwnError(threw),
      'it resets nothing': ({ r, before }) => expect(r.held()).toEqual(before),
      'nothing is sent, then or by a later flush': ({ r }) => {
        r.sync.flush();
        expectTold(r, [[HIGH, { a: 1 }]]);
      },
    },
    rests: true,
  });

  for (const [what, tail, highWater] of [
    ['a high water that leaves no version', [earlier(1, { a: 7 })], HIGH],
    [
      'an envelope that leaves no version',
      [earlier(HIGH, { a: 7 }, 0, 1000)],
      undefined,
    ],
  ] as const)
    scenario({
      name: `a restored tail has ${what}`,
      unarmed: true,
      modes: BOTH,
      run: (mode) => {
        const r = replica(mode);
        const before = r.held();
        const threw = thrownBy(() =>
          r.sync.restore(tail, highWater, [{ path: ['z'], epoch: 3 }], {
            p: 5000,
            l: 0,
          }),
        );
        return { r, before, threw };
      },
      promises: {
        'the restore raises': ({ threw }) => expectOwnError(threw),
        'nothing of the tail is shown or held': ({ r, before }) => {
          expect(r.shown()).toEqual(START());
          expect(r.held()).toEqual(before);
        },
        'the replica lives, and numbers from the start': ({ r }) => {
          r.write({ b: 1 });
          r.sync.flush();
          expectTold(r, [[1, { b: 1 }]]);
        },
      },
      rests: true,
    });

  for (const epoch of [HIGH, HIGH + 1])
    scenario({
      name: `an edit cites an epoch of ${epoch === HIGH ? 'the last safe integer' : 'one above the last safe integer'}`,
      unarmed: true,
      run: () => {
        const r = replica('driver');
        r.receive(envelope(1, { a: 5 }, { p: 10, epoch }));
        r.write({ a: 1 });
        r.sync.flush();
        return { r };
      },
      promises: {
        'it goes out at the epoch it cites': ({ r }) => {
          expectTold(r, [[1, { a: 1 }]]);
          expect(r.heard[0][0].ops[0].epoch).toBe(epoch);
        },
      },
      rests: true,
    });

  scenario({
    name: 'a bumped emission takes the last epoch',
    unarmed: true,
    run: () => {
      const r = replica('driver');
      r.receive(envelope(1, { a: 5 }, { p: 10, epoch: HIGH - 1 }));
      r.emit({ a: 1 }, { bump: true });
      return { r };
    },
    promises: {
      'it goes out at the last safe integer': ({ r }) =>
        expect(r.heard[0].map((env) => env.ops[0].epoch)).toEqual([HIGH]),
    },
    rests: true,
  });

  scenario({
    name: 'a bumped emission finds no epoch above the one it cites',
    unarmed: true,
    run: () => {
      const r = replica('driver');
      r.receive(envelope(1, { a: 5 }, { p: 10, epoch: HIGH }));
      const before = r.held();
      return {
        r,
        before,
        threw: thrownBy(() => r.emit({ a: 1 }, { bump: true })),
      };
    },
    promises: {
      'the call raises': ({ threw }) => expectOwnError(threw),
      'the value is neither shown nor held': ({ r, before }) => {
        expect(r.shown()).toEqual({ ...START(), a: 5 });
        expect(r.held()).toEqual(before);
      },
      'nothing is sent, then or by a later flush': ({ r }) => {
        r.sync.flush();
        expectTold(r, []);
      },
    },
    rests: true,
  });

  // no safe integer follows a fraction, and one follows the whole number a peer writes after it
  scenario({
    name: 'a bumped emission finds a fraction for an epoch',
    unarmed: true,
    run: () => {
      const r = replica('driver');
      r.receive(envelope(1, { a: 5 }, { p: 10, epoch: 0.5 }));
      return { r, threw: thrownBy(() => r.emit({ a: 1 }, { bump: true })) };
    },
    promises: {
      'the call raises, and names the epoch it would have taken': ({
        threw,
      }) => {
        expectOwnError(threw);
        expect((threw as Error).message).toContain('1.5');
      },
      'once a peer wrote there at a whole epoch, a bump goes out': ({ r }) => {
        r.receive(envelope(2, { a: 6 }, { p: 20, epoch: 1 }));
        r.emit({ a: 1 }, { bump: true });
        expect(r.heard[0].map((env) => env.ops[0].epoch)).toEqual([2]);
      },
    },
    rests: true,
  });
});

describe('rule 1: a set the document does not install', () => {
  /** Two spellings of one name are equal to the document, and two values to the diff. */
  const NAMED = (): Doc => ({ ...START(), name: 'Sam' });
  const spelling = (a: Doc, b: Doc): boolean =>
    Object.keys({ ...a, ...b }).every((key) =>
      key === 'name'
        ? String(a[key]).toLowerCase() === String(b[key]).toLowerCase()
        : Object.is(a[key], b[key]),
    );
  const spelled = (mode: Mode): Replica =>
    replica(mode, { start: NAMED(), same: spelling });
  const plain = (mode: Mode): Replica => replica(mode, { start: NAMED() });
  const atRest = ({ r }: Ran): void => expectAtRest(r, NAMED());

  const emission = (make: (mode: Mode) => Replica) => (mode: Mode) => {
    const r = make(mode);
    const before = r.held();
    return { r, before, threw: thrownBy(() => r.emit({ name: 'SAM' })) };
  };
  scenario({
    name: 'an emission sets a value the document calls equal to the one shown',
    modes: BOTH,
    run: emission(spelled),
    promises: {
      'the call raises': ({ threw }) => expectOwnError(threw),
      'the registers and the numbers are as before': ({ r, before }) =>
        expect(r.held()).toEqual(before),
      'nothing is sent, then or by a later flush': ({ r }) => {
        r.sync.flush();
        expectTold(r, []);
      },
      'one clean flush later it is at rest': atRest,
    },
  });
  scenario({
    name: 'an emission sets that value on a document that tells the two apart',
    modes: BOTH,
    unarmed: true,
    run: emission(plain),
    promises: {
      'it is shown and sent': ({ r, threw }) => {
        expect(threw).toBeUndefined();
        expect(r.shown()).toEqual({ ...NAMED(), name: 'SAM' });
        expectTold(r, [[1, { name: 'SAM' }]]);
      },
      'one clean flush later it is at rest': atRest,
    },
  });

  const arrival = (make: (mode: Mode) => Replica) => (mode: Mode) => {
    const r = make(mode);
    const before = r.held();
    const env = envelope(1, { name: 'SAM' }, { p: 10 });
    return { r, before, threw: thrownBy(() => r.receive(env)) };
  };
  scenario({
    name: 'a receive sets a value the document calls equal to the one shown',
    modes: BOTH,
    run: arrival(spelled),
    promises: {
      'the call raises': ({ threw }) => expectOwnError(threw),
      'the receive did not happen': ({ r, before }) =>
        expect(r.held()).toEqual(before),
      'a later flush sends no write': ({ r }) => {
        r.sync.flush();
        expectTold(r, []);
      },
      'one clean flush later it is at rest': atRest,
    },
  });
  scenario({
    name: 'a receive sets that value on a document that tells the two apart',
    modes: BOTH,
    unarmed: true,
    run: arrival(plain),
    promises: {
      'it is shown and held, and nothing is sent': ({ r, threw }) => {
        expect(threw).toBeUndefined();
        expect(r.shown()).toEqual({ ...NAMED(), name: 'SAM' });
        expect(live(r, 'name')).toEqual([['q', 'SAM']]);
        r.sync.flush();
        expectTold(r, []);
      },
      'one clean flush later it is at rest': atRest,
    },
  });

  const tail = (make: (mode: Mode) => Replica) => (mode: Mode) => {
    const r = make(mode);
    const before = r.held();
    const envs = [earlier(1, { name: 'SAM' })];
    return { r, before, threw: thrownBy(() => r.sync.restore(envs, 1)) };
  };
  scenario({
    name: 'a restored tail sets a value the document calls equal to the one shown',
    modes: BOTH,
    run: tail(spelled),
    promises: {
      'the restore raises': ({ threw }) => expectOwnError(threw),
      'the tail was not taken': ({ r, before }) =>
        expect(r.held()).toEqual(before),
      'the replica has ended': ({ r }) => expectEnded(r),
    },
  });
  scenario({
    name: 'a restored tail sets that value on a document that tells the two apart',
    modes: BOTH,
    unarmed: true,
    run: tail(plain),
    promises: {
      'it is shown and held, and the replica lives': ({ r, threw }) => {
        expect(threw).toBeUndefined();
        expect(live(r, 'name')).toEqual([['me', 'SAM']]);
        r.write({ a: 1 });
        r.sync.flush();
        expect(r.shown()).toEqual({ ...NAMED(), name: 'SAM', a: 1 });
        expectTold(r, [[2, { a: 1 }]]);
      },
    },
  });
});

/**
 * A document whose `equal` writes it and then answers `true` for a value the replica sets was not
 * set, and shows what that code wrote. Its own `equal` is asked once more to tell that apart from a
 * value that was set and written over.
 */
describe('rule 1: a set the document refuses after its `equal` wrote', () => {
  type Compare = (write: () => void) => unknown;
  type Kind = 'no scope' | 'override' | 'commitScope';
  type Holder = 'a signal' | 'a store';
  const SHOWN: Doc = { a: 7, e: 7 };
  const FROM_PEER = envelope(1, { q: 8 }, { p: 2000 });

  /** `compare` runs for each comparison of two objects; `lookup` is what the replica finds. */
  const refusing = (
    compare: Compare,
    more: { readonly on?: Holder; readonly lookup?: PropertyDescriptor } = {},
  ) => {
    let isOn = true;
    let isInside = false;
    const equal = (a: Doc, b: Doc): boolean => {
      if (Object.is(a, b)) return true;
      if (!isOn || isInside) return false;
      isInside = true;
      try {
        return compare(() =>
          source.update((d) => ({ ...d, e: 'asked' })),
        ) as boolean;
      } finally {
        isInside = false;
      }
    };
    const source: WritableSignal<Doc> =
      more.on === 'a store'
        ? TestBed.runInInjectionContext(() => store<Doc>(SHOWN, { equal }))
        : signal(SHOWN, { equal });
    const document = more.lookup
      ? Object.defineProperty(
          Object.assign(() => source(), source),
          SIGNAL,
          more.lookup,
        )
      : source;
    const sync = opSync(document, {
      writer: 'me',
      origin: 'me',
      driver: () => ({ destroy: () => undefined }),
      clock: createHlcClock(() => 100),
    });
    const frontier = sync.captureFrontier();
    const sent: Doc[] = [];
    sync.subscribe((env) =>
      sent.push(
        Object.fromEntries(
          env.ops.map((op) => [
            op.path.join('.'),
            op.kind === 'set' ? op.next : op.kind,
          ]),
        ),
      ),
    );
    return {
      source,
      sync,
      sent,
      calm: () => {
        isOn = false;
      },
      shown: (): Doc => ({ ...untracked(source) }),
      within: (kind: Kind, call: () => void): void => {
        if (kind === 'no scope') call();
        else if (kind === 'override') sync.override(call);
        else sync.commitScope(frontier, call);
      },
    };
  };
  const writesAndRefuses: Compare = (write) => {
    write();
    return true;
  };

  for (const on of ['a signal', 'a store'] as const)
    for (const kind of ['no scope', 'override', 'commitScope'] as const)
      for (const [what, call] of [
        ['a receive', (sync) => sync.receive(FROM_PEER)],
        [
          'an emission',
          (sync) => sync.emitOps([{ kind: 'set', path: ['q'], next: 8 }]),
        ],
      ] as readonly (readonly [string, (sync: OpSync<Doc>) => void])[])
        it(`${what} on ${on}, ${kind}: it raises, nothing of it was taken, and it works again once the set is taken`, () => {
          const r = refusing(writesAndRefuses, { on });
          const threw = thrownBy(() => r.within(kind, () => call(r.sync)));
          r.calm();
          expectOwnError(threw);
          expect((threw as Error).message).toContain('did not take a value');
          expect(r.shown()).toEqual({ a: 7, e: 'asked' });
          expect(r.sync.watermark()).toEqual({});
          // in a scope what asked code wrote is owed: the set back was refused too
          const stays = kind === 'no scope';
          expect(r.sync.settled()).toBe(stays);
          r.sync.flush();
          const shown = stays ? { a: 7, e: 'asked' } : SHOWN;
          const own = stays ? [{ e: 'asked' }] : [];
          expect(r.shown()).toEqual(shown);
          expect(r.sync.settled()).toBe(true);
          expect(r.sent).toEqual(own);
          call(r.sync);
          expect(r.shown()).toEqual({ ...shown, q: 8 });
          expect(r.sent).toEqual([
            ...own,
            ...(what === 'an emission' ? [{ q: 8 }] : []),
          ]);
        });

  for (const on of ['a signal', 'a store'] as const) {
    it(`a receive of the values shown, on ${on}: it is taken, and only what the comparator wrote goes out`, () => {
      const r = refusing(writesAndRefuses, { on });
      r.sync.receive(envelope(1, { a: 7 }, { p: 2000 }));
      r.calm();
      r.sync.flush();
      expect(r.sync.watermark()['q']).toBe(1);
      expect(r.shown()).toEqual({ a: 7, e: 'asked' });
      expect(r.sent).toEqual([{ e: 'asked' }]);
    });

    it(`the comparator writes and tells the two apart, on ${on}: the receive is taken, and its write is written over`, () => {
      const r = refusing(
        (write) => {
          write();
          return false;
        },
        { on },
      );
      r.sync.receive(FROM_PEER);
      r.calm();
      r.sync.flush();
      expect(r.shown()).toEqual({ a: 7, e: 7, q: 8 });
      expect(r.sent).toEqual([]);
    });

    for (const [what, change, shown, sent] of [
      [
        'adds a value',
        { e: 'watched' },
        { a: 7, e: 'watched', q: 8 },
        { e: 'watched' },
      ],
      [
        'takes the new value out again',
        { q: undefined },
        { a: 7, e: 7 },
        { q: 'delete' },
      ],
    ] as readonly (readonly [string, Doc, Doc, Doc])[])
      it(`a watcher ${what} once a receive set it, on ${on}: the receive is taken, and that goes out`, () => {
        const r = refusing(() => false, { on });
        let left = 1;
        createWatch(
          () => void r.source(),
          () => {
            if (left-- <= 0) return;
            r.source.update((d) =>
              Object.fromEntries(
                Object.entries({ ...d, ...change }).filter(
                  ([, value]) => value !== undefined,
                ),
              ),
            );
          },
          true,
        ).run();
        r.sync.receive(FROM_PEER);
        r.sync.flush();
        expect(r.sync.watermark()['q']).toBe(1);
        expect(r.shown()).toEqual(shown);
        expect(r.sent).toEqual([sent]);
      });
  }

  // `equal` is read from Angular's internals: when that gives no plain `true`, a value that is not
  // shown is taken to have been written over, and no receive is refused for it
  for (const [what, compare, lookup] of [
    ['no `equal` can be reached', writesAndRefuses, { value: {} }],
    ['the signal has no internals', writesAndRefuses, { value: undefined }],
    [
      'the lookup of its `equal` raises',
      writesAndRefuses,
      {
        get: () => {
          throw new Error('the internals changed');
        },
      },
    ],
    [
      'the `equal` that is found raises',
      writesAndRefuses,
      {
        value: {
          equal: () => {
            throw new Error('the internals changed');
          },
        },
      },
    ],
    [
      'its `equal` answers with no boolean',
      (write) => {
        write();
        return 1;
      },
      undefined,
    ],
  ] as readonly (readonly [
    string,
    Compare,
    PropertyDescriptor | undefined,
  ])[]) {
    it(`${what}: a receive whose set is refused is taken, and the change of the document goes out`, () => {
      const r = refusing(compare, { lookup });
      r.sync.receive(FROM_PEER);
      r.calm();
      r.sync.flush();
      expect(r.sync.watermark()['q']).toBe(1);
      expect(r.shown()).toEqual({ a: 7, e: 'asked' });
      expect(r.sent).toEqual([{ q: 'delete', e: 'asked' }]);
    });
    it(`${what}: an ordinary receive is taken and shown`, () => {
      const r = refusing(compare, { lookup });
      r.calm();
      r.sync.receive(FROM_PEER);
      r.sync.flush();
      expect(r.shown()).toEqual({ a: 7, e: 7, q: 8 });
      expect(r.sent).toEqual([]);
    });
  }

  it('an `equal` that is asked again may not call the replica', () => {
    const raised: unknown[] = [];
    const r = refusing(writesAndRefuses, {
      lookup: {
        value: {
          equal: () => {
            raised.push(
              thrownBy(() =>
                r.sync.receive(envelope(1, { c: 9 }, { p: 90, origin: 'z' })),
              ),
            );
            return true;
          },
        },
      },
    });
    expectOwnError(thrownBy(() => r.sync.receive(FROM_PEER)));
    expect(raised.length).toBeGreaterThan(0);
    for (const error of raised)
      expect((error as Error).message).toContain('receive was called by');
    expect(r.sync.watermark()).toEqual({});
  });

  it('the `equal` is not asked again when the document shows what was set, or what it showed before', () => {
    for (const answer of [false, true]) {
      let asked = 0;
      const r = refusing(() => answer, {
        lookup: {
          get: () => {
            asked++;
            return undefined;
          },
        },
      });
      expect(thrownBy(() => r.sync.receive(FROM_PEER)) !== undefined).toBe(
        answer,
      );
      expect(asked).toBe(0);
    }
  });
});

describe('rule 2: a take-up that raised is tried again by the next flush, and not before', () => {
  for (const [who, place, skip] of BEFORE_THE_NUMBER)
    if (!skip)
      scenario({
        name: `${who} raises every time it is asked`,
        modes: EFFECT,
        run: (mode) => {
          const r = replica(mode, { callerFloors: place === 'floor' });
          r.write(EDIT);
          r.raiseAt(place, { times: Infinity });
          const asked = r.asked(place);
          for (let i = 0; i < 5; i++) thrownBy(() => TestBed.tick());
          return { r, asked: r.asked(place) - asked };
        },
        promises: {
          'five ticks ask once, the edit stays pending, and one clean flush sends it':
            ({ r, asked }) => {
              expect(asked).toBe(1);
              expect(r.sync.behind()).toBe(true);
              r.disarm();
              r.sync.flush();
              expectTold(r, [[1, EDIT]]);
            },
          'when the document changes the next tick tries again, with both edits':
            ({ r }) => {
              r.disarm();
              r.write({ b: 2 });
              TestBed.tick();
              expectTold(r, [[1, { ...EDIT, b: 2 }]]);
            },
        },
        rests: true,
      });

  scenario({
    name: 'the clock writes the document as it stamps an edit, and then raises',
    modes: EFFECT,
    run: (mode) => {
      const r = replica(mode);
      r.write({ a: 1 });
      const error = new ArmedRaise('next raised');
      r.arm('next', () => {
        r.write({ b: 2 });
        throw error;
      });
      return { r, error, threw: thrownBy(() => r.sync.flush()) };
    },
    promises: {
      'the document is another than the one the take-up read: the next tick sends both':
        ({ r, error, threw }) => {
          expect(threw).toBe(error);
          TestBed.tick();
          expectTold(r, [[1, { a: 1, b: 2 }]]);
        },
    },
    rests: true,
  });

  scenario({
    name: 'a subscriber raises on the first of two queued writes in a flush',
    modes: EFFECT,
    run: (mode) => {
      const r = replica(mode);
      queueTwo(r);
      r.raiseAt('second-subscriber');
      return { r, threw: thrownBy(() => r.sync.flush()) };
    },
    promises: {
      'the next tick tells the one that waits': ({ r, threw }) => {
        expect(threw).toBe(r.raises[0]);
        expectTold(r, [TWO[0]]);
        TestBed.tick();
        expectTold(r, TWO);
      },
    },
    rests: true,
  });
});

describe('rule 3: while an own write cannot be taken up, nothing else is', () => {
  const METHODS: readonly (readonly [
    string,
    (
      r: Replica,
      more: {
        state: OpSyncCheckpoint<Doc>;
        frontier: DotFrontier;
        body: () => void;
      },
    ) => void,
  ])[] = [
    ['receive', (r) => r.receive(envelope(2, { b: 7 }, { p: 20 }))],
    ['hydrate', (r, { state }) => r.sync.hydrate(state)],
    ['emitOps', (r) => r.emit({ b: 7 })],
    ['seed', (r) => r.sync.seed()],
    ['override', (r, { body }) => r.sync.override(body)],
    [
      'commitScope',
      (r, { frontier, body }) => r.sync.commitScope(frontier, body),
    ],
    ['captureFrontier', (r) => void r.sync.captureFrontier()],
    ['snapshot', (r) => void r.sync.snapshot()],
  ];
  for (const [method, call] of METHODS)
    scenario({
      name: `the clock raises every time, and ${method} is called with an edit pending`,
      modes: BOTH,
      run: (mode) => {
        const r = replica(mode);
        const state = checkpoint(HIGHER, envelope(2, { b: 7 }, { p: 20 }));
        r.receive(HIGHER);
        const frontier = r.sync.captureFrontier();
        r.write(EDIT);
        const before = r.held();
        let bodies = 0;
        r.raiseAt('next', { times: Infinity });
        const threw = thrownBy(() =>
          call(r, {
            state,
            frontier,
            body: () => {
              bodies++;
              r.write({ b: 7 });
            },
          }),
        );
        return { r, before, threw, ran: () => bodies };
      },
      promises: {
        'it throws what the take-up raised': ({ r, threw }) =>
          expect(threw).toBe(r.raises[0]),
        'it does nothing of its own': ({ r, before, ran }) => {
          expect(ran()).toBe(0);
          expect(r.shown()).toEqual({ ...START(), ...EDIT });
          expect(r.held()).toEqual(before);
          expectTold(r, []);
        },
        'the edit is still pending, and a clean flush sends it': ({ r }) => {
          expect(r.sync.behind()).toBe(true);
          r.disarm();
          r.sync.flush();
          expectTold(r, [[1, EDIT]]);
        },
      },
      rests: true,
    });
});

describe('rule 4: every subscriber hears a write once, and no raise is dropped', () => {
  scenario({
    name: 'the first of two subscribers raises',
    modes: BOTH,
    run: (mode) => {
      const r = replica(mode);
      r.write({ a: 1 });
      r.raiseAt('first-subscriber');
      return { r, threw: thrownBy(() => r.sync.flush()) };
    },
    promises: {
      'the call throws that raise': ({ r, threw }) =>
        expect(threw).toBe(r.raises[0]),
      'both hear the write': ({ r }) => expectTold(r, [[1, { a: 1 }]]),
      'neither hears it again': ({ r }) => {
        r.sync.flush();
        expectTold(r, [[1, { a: 1 }]]);
      },
    },
    rests: true,
  });

  scenario({
    name: 'a subscriber raises on the first of two queued writes',
    modes: EFFECT,
    run: (mode) => {
      const r = replica(mode);
      queueTwo(r);
      r.raiseAt('first-subscriber');
      return { r, threw: thrownBy(() => r.sync.flush()) };
    },
    promises: {
      'the call throws that raise': ({ r, threw }) =>
        expect(threw).toBe(r.raises[0]),
      'both hear the first, and the second stays queued': ({ r }) => {
        expectTold(r, [TWO[0]]);
        expect(r.sync.behind()).toBe(true);
      },
      'the next flush tells the second': ({ r }) => {
        r.sync.flush();
        expectTold(r, TWO);
      },
    },
    rests: true,
  });

  /** The first subscriber flushes as it is told and keeps what that threw; the second raises. */
  const nested = (r: Replica) => {
    const error = new ArmedRaise('second subscriber raised');
    const inner: unknown[] = [];
    let raised = false;
    r.arm('first-subscriber', () => {
      r.arm('second-subscriber', () => {
        raised = true;
        throw error;
      });
      inner.push(thrownBy(() => r.sync.flush()));
    });
    const threw = thrownBy(() => r.sync.flush());
    expect(raised).toBe(true);
    return { r, error, inner, threw };
  };
  scenario({
    name: 'a subscriber flushes as it is told, and the other raises',
    modes: BOTH,
    run: (mode) => {
      const r = replica(mode);
      r.write({ a: 1 });
      return nested(r);
    },
    promises: {
      'the call that began the telling throws the raise, not the flush of the subscriber':
        ({ inner, threw, error }) => {
          expect(inner).toEqual([undefined]);
          expect(threw).toBe(error);
        },
      'both hear the write once': ({ r }) => {
        r.sync.flush();
        expectTold(r, [[1, { a: 1 }]]);
      },
    },
    rests: true,
  });
  scenario({
    name: 'a subscriber flushes as it is told of the first of two queued writes, and the other raises on it',
    modes: EFFECT,
    run: (mode) => {
      const r = replica(mode);
      queueTwo(r);
      return nested(r);
    },
    promises: {
      'the second write stays queued, also for the flush of the subscriber': ({
        r,
      }) => expectTold(r, [TWO[0]]),
      'the next flush tells the second': ({ r }) => {
        r.sync.flush();
        expectTold(r, TWO);
      },
    },
    rests: true,
  });
});

describe('rule 5, its last paragraph: an emission and a seed tell last', () => {
  const CALLS = [
    {
      what: 'an emission',
      call: (r: Replica) => r.emit({ b: 2 }),
      own: { b: 2 } as Doc,
      registers: ['a', 'b'],
    },
    {
      what: 'a seed',
      call: (r: Replica) => r.sync.seed(),
      own: { '': { ...START(), a: 1 } } as Doc,
      registers: [''],
    },
  ] as const;
  for (const { what, call, own, registers } of CALLS) {
    const paths = (r: Replica): string[] =>
      r.held().registers.map((reg) => reg.path);
    scenario({
      name: `${what} is made with an older edit pending`,
      modes: BOTH,
      run: (mode) => {
        const r = replica(mode);
        r.write({ a: 1 });
        const seen: unknown[] = [];
        r.arm('first-subscriber', () =>
          seen.push([r.sync.watermark(), paths(r)]),
        );
        call(r);
        return { r, seen };
      },
      promises: {
        'nobody is told of the older write before the call has done its work':
          ({ seen }) => expect(seen).toEqual([[{ me: 2 }, registers]]),
        'both writes are told when it returns': ({ r }) =>
          expectTold(r, [
            [1, { a: 1 }],
            [2, own],
          ]),
      },
      rests: true,
    });

    scenario({
      name: `${what} is made, and a subscriber raises on the older edit`,
      modes: BOTH,
      run: (mode) => {
        const r = replica(mode);
        r.write({ a: 1 });
        r.raiseAt('first-subscriber');
        return { r, threw: thrownBy(() => call(r)) };
      },
      promises: {
        'the call has made its own write and throws the raise': ({
          r,
          threw,
        }) => {
          expect(threw).toBe(r.raises[0]);
          expect(r.sync.watermark()).toEqual({ me: 2 });
          expect(paths(r)).toEqual(registers);
        },
        'the next flush tells its write': ({ r }) => {
          r.sync.flush();
          expectTold(r, [
            [1, { a: 1 }],
            [2, own],
          ]);
        },
      },
      rests: true,
    });

    scenario({
      name: `${what} is made with an older write queued`,
      modes: EFFECT,
      unarmed: true,
      run: (mode) => {
        const r = replica(mode);
        r.write({ a: 1 });
        r.receive(envelope(1, { c: 0 }, { p: 1 }));
        expect(told(r, 0)).toEqual([]);
        call(r);
        return { r };
      },
      promises: {
        'neither is told when it returns, and the next tick tells both, in order':
          ({ r }) => {
            expectTold(r, []);
            TestBed.tick();
            expectTold(r, [
              [1, { a: 1 }],
              [2, own],
            ]);
          },
      },
      rests: true,
    });

    // it opens by taking up until nothing is pending
    scenario({
      name: `${what} is made, and the clock writes the document as it stamps the older edit`,
      modes: BOTH,
      run: (mode) => {
        const r = replica(mode);
        r.write({ a: 1 });
        r.arm('next', () => r.write({ c: 3 }));
        call(r);
        r.sync.flush();
        return { r };
      },
      promises: {
        "the clock's write goes out before the call's own": ({ r }) =>
          expect(
            told(r, 0).map(([version, values]) => [
              version,
              Object.keys(values),
            ]),
          ).toEqual([
            [1, ['a']],
            [2, ['c']],
            [3, Object.keys(own)],
          ]),
      },
      rests: true,
    });
  }

  scenario({
    name: 'a seed is made with an older write queued by a call that raised',
    modes: BOTH,
    run: (mode) => {
      const r = replica(mode);
      r.write({ a: 1 });
      r.sync.flush();
      r.raiseAt('behind-watcher');
      expect(thrownBy(() => r.emit({ a: 1 }))).toBe(r.raises[0]);
      r.sync.seed();
      return { r };
    },
    promises: {
      'with a driver both are told when it returns; without one the next tick tells both, in order':
        ({ r }, mode) => {
          if (mode === 'effect') {
            expectTold(r, [[1, { a: 1 }]]);
            TestBed.tick();
          }
          expectTold(r, [
            [1, { a: 1 }],
            [2, { a: 1 }],
            [3, { '': { ...START(), a: 1 } }],
          ]);
        },
    },
    rests: true,
  });

  scenario({
    name: 'a subscriber told of an older edit receives a write at the path an emission writes',
    modes: BOTH,
    run: (mode) => {
      const r = replica(mode);
      r.write({ a: 1 });
      r.arm('first-subscriber', () =>
        r.receive(envelope(1, { b: 7 }, { p: 10 })),
      );
      r.emit({ b: 2 });
      r.sync.flush();
      return { r };
    },
    promises: {
      'the emission cites what the replica held as it was called': ({ r }) => {
        const emission = r.heard[0].find((env) => env.version === 2);
        expect(emission?.ops.map((op) => [op.path, op.cites])).toEqual([
          [['b'], []],
        ]);
      },
    },
    rests: true,
  });
});

describe('rule 7: a seed is whole or not at all', () => {
  for (const [who, place, skip] of [
    ['the clock', 'next', 0],
    ['the fold of the root', 'root-fold', 0],
    [
      'the fold of the root, asked a second time about a lone write,',
      'root-fold',
      1,
    ],
  ] as const)
    scenario({
      name: `${who} raises in a seed`,
      modes: BOTH,
      run: (mode) => {
        const r = replica(mode);
        r.receive(envelope(1, { c: 4 }, { p: 10 }));
        r.emit({ a: 1 }, { bump: true });
        const before = r.held();
        expect(before.floors).toEqual([{ path: ['a'], epoch: 1 }]);
        const stamp = r.sync.lastStamp();
        r.raiseAt(place, { skip });
        return { r, before, stamp, threw: thrownBy(() => r.sync.seed()) };
      },
      promises: {
        'the call throws that raise': ({ r, threw }) =>
          expect(threw).toBe(r.raises[0]),
        'the registers, the floors and the numbers are as before': ({
          r,
          before,
        }) => expect(r.held()).toEqual(before),
        'the last stamp is as before': ({ r, stamp }) =>
          expect(r.sync.lastStamp()).toEqual(stamp),
        // the replica replays its recent own writes over a checkpoint that does not cover them
        'the own writes from before it are still replayed over a checkpoint': ({
          r,
        }) => {
          r.sync.hydrate(checkpoint());
          expect(r.shown()).toEqual({ ...START(), a: 1 });
          expect(live(r, 'a')).toEqual([['me', 1]]);
        },
        'the seed is not sent, and the next one goes out as the next version':
          ({ r }) => {
            r.sync.flush();
            expectTold(r, [[1, { a: 1 }]]);
            r.sync.seed();
            expectTold(r, [
              [1, { a: 1 }],
              [2, { '': { ...START(), a: 1, c: 4 } }],
            ]);
          },
      },
      rests: true,
    });
});

describe('rule 8: a restored tail is one step', () => {
  // `z` is in no envelope: its floor is known from the stored floors alone
  const TAIL = [
    earlier(1, { a: 7 }),
    earlier(2, { b: 8 }, 1),
    earlier(3, { a: 9 }),
  ];
  const FLOORS = [
    { path: ['b'], epoch: 1 },
    { path: ['z'], epoch: 3 },
  ];
  const CLOCK: Hlc = { p: 5000, l: 0 };
  const restore = (r: Replica): void => r.sync.restore(TAIL, 4, FLOORS, CLOCK);
  const expectAbove = (env: OpEnvelope | undefined): void => {
    expect(env?.version).toBe(5);
    expect(compareHlc(env?.hlc ?? { p: 0, l: 0 }, CLOCK)).toBeGreaterThan(0);
  };

  scenario({
    name: 'nothing raises',
    modes: BOTH,
    unarmed: true,
    run: (mode) => {
      const r = replica(mode);
      restore(r);
      return { r };
    },
    promises: {
      'the tail is shown and held, with its high water and its floors': ({
        r,
      }) => {
        expect(r.shown()).toEqual({ ...START(), a: 9, b: 8 });
        expect([live(r, 'a'), live(r, 'b')]).toEqual([
          [['me', 9]],
          [['me', 8]],
        ]);
        expect(r.sync.watermark()).toEqual({ me: 4 });
        expect(r.sync.floors()).toEqual(FLOORS);
      },
      'the next write goes out above it, at the floors it stored': ({ r }) => {
        r.write({ b: 1, z: 1 });
        r.sync.flush();
        expectTold(r, [[5, { b: 1, z: 1 }]]);
        expectAbove(r.heard[0][0]);
        expect(r.heard[0][0].ops.map((op) => op.epoch)).toEqual([1, 3]);
      },
    },
  });

  for (const [who, place, skip] of [
    ['the clock, at the first stamp it observes,', 'observe', 0],
    ['the clock, at a later stamp it observes,', 'observe', 1],
    ['the fold of the first envelope', 'fold', 0],
    ['the fold of a later envelope', 'fold', 1],
    ["the document's comparator", 'equal', 0],
  ] as const)
    scenario({
      name: `${who} raises in a restore`,
      modes: BOTH,
      run: (mode) => {
        const r = replica(mode);
        const before = r.held();
        r.raiseAt(place, { skip });
        return { r, before, threw: thrownBy(() => restore(r)) };
      },
      promises: {
        'the call throws that raise': ({ r, threw }) =>
          expect(threw).toBe(r.raises[0]),
        'nothing of the tail is shown or held': ({ r, before }) => {
          expect(r.shown()).toEqual(START());
          expect(r.held()).toEqual(before);
        },
        'the replica has ended': ({ r }) => expectEnded(r),
      },
    });

  scenario({
    name: 'a restore fails with a write queued, and a subscriber raises as it is told of it',
    modes: EFFECT,
    run: (mode) => {
      const r = replica(mode);
      r.write({ c: 1 });
      r.receive(envelope(1, { b: 1 }, { p: 1 }));
      const error = new ArmedRaise('fold raised');
      let subscriberRaised = false;
      r.arm('fold', () => {
        r.arm('first-subscriber', () => {
          subscriberRaised = true;
          throw new ArmedRaise('first subscriber raised');
        });
        throw error;
      });
      const threw = thrownBy(() => restore(r));
      return { r, error, threw, subscriberRaised };
    },
    promises: {
      'both subscribers hear the write, and the call throws what failed the restore':
        ({ r, error, threw, subscriberRaised }) => {
          expectTold(r, [[1, { c: 1 }]]);
          expect(subscriberRaised).toBe(true);
          expect(threw).toBe(error);
        },
    },
  });

  // from the document's set on the tail is in, so the raise is late
  scenario({
    name: 'a watcher of the document raises as the tail is set',
    modes: BOTH,
    run: (mode) => {
      const r = replica(mode);
      r.raiseAt('document-watcher');
      return { r, threw: thrownBy(() => restore(r)) };
    },
    promises: {
      'the call throws that raise': ({ r, threw }) =>
        expect(threw).toBe(r.raises[0]),
      'the whole tail is shown and held': ({ r }) => {
        expect(r.shown()).toEqual({ ...START(), a: 9, b: 8 });
        expect(r.sync.watermark()).toEqual({ me: 4 });
        expect(r.sync.floors()).toEqual(FLOORS);
        expect(r.sync.behind()).toBe(false);
      },
      'the replica lives, and the next write goes out above the tail': ({
        r,
      }) => {
        r.write({ c: 1 });
        r.sync.flush();
        expectTold(r, [[5, { c: 1 }]]);
        expectAbove(r.heard[0][0]);
      },
    },
  });

  for (const [where, edit, after] of [
    ['at a path the tail does not write', { c: 1 }, { a: 9, b: 8, c: 1 }],
    ['at a path the tail writes', { a: 1 }, { a: 1, b: 8, c: 0 }],
  ] as const)
    scenario({
      name: `a tail is restored with an edit pending ${where}`,
      modes: BOTH,
      unarmed: true,
      run: (mode) => {
        const r = replica(mode);
        r.write(edit);
        restore(r);
        return { r };
      },
      promises: {
        'the edit is shown on top': ({ r }) => expect(r.shown()).toEqual(after),
        'the next flush sends it, above the tail': ({ r }) => {
          r.sync.flush();
          expectTold(r, [[5, edit]]);
          expectAbove(r.heard[0][0]);
        },
      },
    });

  scenario({
    name: 'a tail with no envelope',
    modes: BOTH,
    unarmed: true,
    run: (mode) => {
      const r = replica(mode);
      r.sync.restore([], 4, FLOORS, CLOCK);
      r.write({ a: 1, z: 1 });
      r.sync.flush();
      return { r };
    },
    promises: {
      'its high water, its floors and its clock count': ({ r }) => {
        expectTold(r, [[5, { a: 1, z: 1 }]]);
        expectAbove(r.heard[0][0]);
        expect(r.heard[0][0].ops.map((op) => op.epoch)).toEqual([0, 3]);
      },
      'a peer that holds the earlier life takes the next write': ({ r }) => {
        const peer = peerWith([...TAIL, earlier(4, { c: 6 }), ...r.heard[0]]);
        expect(peer.shown()).toEqual({ a: 1, b: 8, c: 6, z: 1 });
        expect(peer.sync.watermark()).toEqual({ me: 5 });
      },
    },
  });

  // a number of the tail is known before the tail is in, or no later write has a safe number
  for (const key of ['version', 'origin'] as const)
    for (const [what, act] of [
      [
        'raises',
        () => {
          throw new ArmedRaise('getter raised');
        },
      ],
      ['flushes', (r) => r.sync.flush()],
    ] as readonly (readonly [string, (r: Replica) => void])[])
      scenario({
        name: `the ${key} of a restored envelope is read by a getter that ${what} once the tail is shown`,
        modes: BOTH,
        run: (mode) => {
          const r = replica(mode);
          const kept = earlier(1, { a: 7 });
          const act7 = (): void => {
            if (r.shown()['a'] === 7) act(r);
          };
          r.arm('getter', act7, { times: Infinity });
          const threw = thrownBy(() =>
            r.sync.restore([readingAsks(r, kept, key)], 1),
          );
          return { r, kept, threw };
        },
        promises: {
          'the restore takes the tail with its number, and tells nobody': ({
            r,
            threw,
          }) => {
            expect(threw).toBeUndefined();
            expect(r.shown()).toEqual({ ...START(), a: 7 });
            expect(r.sync.watermark()).toEqual({ me: 1 });
            expectTold(r, []);
          },
          'the next edit goes out under the next number, and a peer that holds the tail keeps it':
            ({ r, kept }) => {
              r.write({ b: 2 });
              r.sync.flush();
              expectTold(r, [[2, { b: 2 }]]);
              expect(peerWith([kept, ...r.heard[0]]).shown()).toEqual(
                r.shown(),
              );
            },
        },
      });

  // none of its numbers is known then, so no next number is safe
  const partOf =
    (key: keyof OpEnvelope) =>
    (r: Replica): void =>
      r.sync.restore(
        [TAIL[0], readingAsks(r, TAIL[1], key), TAIL[2]],
        4,
        FLOORS,
        CLOCK,
      );
  for (const [what, call] of [
    ...(
      [
        'proto',
        'instance',
        'origin',
        'writer',
        'version',
        'hlc',
        'policyVersion',
        'ops',
        'seed',
      ] as const
    ).map((key) => [`the ${key} of an envelope`, partOf(key)] as const),
    [
      'the stamp of an envelope',
      (r) =>
        r.sync.restore(
          [TAIL[0], { ...TAIL[1], hlc: readingAsks(r, TAIL[1].hlc, 'p') }],
          4,
        ),
    ],
    [
      'the high water',
      (r) => {
        const highWater = {
          valueOf: () => {
            r.reach('getter');
            return 4;
          },
        };
        r.sync.restore(TAIL, highWater as unknown as number, FLOORS, CLOCK);
      },
    ],
    [
      'the path of a floor',
      (r) =>
        r.sync.restore(TAIL, 4, [readingAsks(r, FLOORS[1], 'path')], CLOCK),
    ],
    [
      'the epoch of a floor',
      (r) =>
        r.sync.restore(TAIL, 4, [readingAsks(r, FLOORS[1], 'epoch')], CLOCK),
    ],
    [
      'the clock high',
      (r) => r.sync.restore(TAIL, 4, FLOORS, readingAsks(r, CLOCK, 'l')),
    ],
  ] as readonly (readonly [string, (r: Replica) => void])[])
    scenario({
      name: `a getter raises as a restore reads ${what}`,
      modes: BOTH,
      run: (mode) => {
        const r = replica(mode);
        const before = r.held();
        r.raiseAt('getter');
        return { r, before, threw: thrownBy(() => call(r)) };
      },
      promises: {
        'the call throws that raise': ({ r, threw }) => {
          expect(r.raises).toHaveLength(1);
          expect(threw).toBe(r.raises[0]);
        },
        'nothing of the tail is shown or held': ({ r, before }) => {
          expect(r.shown()).toEqual(START());
          expect(r.held()).toEqual(before);
        },
        'the replica has ended': ({ r }) => expectEnded(r),
      },
    });

  for (const key of ['proto', 'version'] as const)
    scenario({
      name: `a getter destroys the replica as a restore reads the ${key} of an envelope`,
      modes: BOTH,
      run: (mode) => {
        const r = replica(mode);
        const before = r.held();
        r.arm('getter', () => r.sync.destroy());
        return { r, before, threw: thrownBy(() => partOf(key)(r)) };
      },
      promises: {
        "the destroy is refused: the restore raises an error of the replica's own":
          ({ threw }) => {
            expectOwnError(threw);
            expect((threw as Error).message).toContain('destroy was called by');
          },
        'nothing of the tail is shown or held': ({ r, before }) => {
          expect(r.shown()).toEqual(START());
          expect(r.held()).toEqual(before);
        },
        'the replica has ended': ({ r }) => expectEnded(r),
      },
    });

  scenario({
    name: 'the version of a restored envelope raises when it is read later, as a checkpoint is loaded',
    modes: BOTH,
    unarmed: true,
    run: (mode) => {
      const r = replica(mode);
      r.sync.restore([readingAsks(r, earlier(1, { a: 7 }), 'version')], 1);
      r.raiseAt('getter', { times: Infinity });
      return { r, threw: thrownBy(() => r.sync.hydrate(checkpoint())) };
    },
    promises: {
      'the checkpoint is loaded, and the envelope is replayed over it': ({
        r,
        threw,
      }) => {
        expect(threw).toBeUndefined();
        expect(live(r, 'a')).toEqual([['me', 7]]);
        expect(r.shown()).toEqual({ ...START(), a: 7 });
      },
    },
  });

  scenario({
    name: 'the caller changes the path of a floor it restored',
    modes: BOTH,
    unarmed: true,
    run: (mode) => {
      const r = replica(mode);
      const path = ['z'];
      r.sync.restore([], 4, [{ path, epoch: 3 }]);
      path[0] = 'y';
      return { r };
    },
    promises: {
      'the replica keeps the floor it was handed': ({ r }) =>
        expect(r.sync.floors()).toEqual([{ path: ['z'], epoch: 3 }]),
    },
  });
});

describe('rule 8: `onReject` is told of what a restore dropped once the tail is in', () => {
  const dropped = (version: number): OpEnvelope => ({
    ...earlier(version, { c: 6 }),
    proto: 1,
  });

  scenario({
    name: 'the hook destroys the replica on the first of two dropped envelopes',
    modes: BOTH,
    run: (mode) => {
      const r = replica(mode);
      let atHook: unknown;
      r.arm('reject-hook', () => {
        atHook = [r.shown(), r.sync.watermark()];
        r.sync.destroy();
      });
      const tail = [dropped(1), earlier(2, { a: 7 }), dropped(3)];
      const threw = thrownBy(() => r.sync.restore(tail, 3));
      return { r, atHook, threw };
    },
    promises: {
      'the restore raises nothing': ({ threw }) =>
        expect(threw).toBeUndefined(),
      'the tail is in as the hook is called, and stays': ({ r, atHook }) => {
        const taken = [{ ...START(), a: 7 }, { me: 3 }];
        expect(atHook).toEqual(taken);
        expect([r.shown(), r.sync.watermark()]).toEqual(taken);
      },
      'the replica has ended, and the hook is not called again': ({ r }) => {
        expectEnded(r);
        expect(r.rejected).toEqual([1]);
      },
    },
  });

  for (const [what, tail, highWater, next] of [
    [
      'and one that is kept',
      [dropped(1), earlier(1, { a: 7 }), dropped(2)],
      undefined,
      2,
    ],
    ['and none that is kept', [dropped(1), dropped(2)], 2, 3],
  ] as const)
    scenario({
      name: `the hook writes and flushes, with dropped envelopes ${what}`,
      modes: BOTH,
      run: (mode) => {
        const r = replica(mode);
        r.arm('reject-hook', () => {
          r.write({ b: 2 });
          r.sync.flush();
        });
        return { r, threw: thrownBy(() => r.sync.restore(tail, highWater)) };
      },
      promises: {
        'its write goes out above the numbers of the tail': ({ r, threw }) => {
          expect(threw).toBeUndefined();
          expectTold(r, [[next, { b: 2 }]]);
        },
        'the hook is told of every dropped envelope, in their order': ({ r }) =>
          expect(r.rejected).toEqual([1, 2]),
      },
    });

  scenario({
    name: 'the hook raises on the first of two dropped envelopes',
    modes: BOTH,
    run: (mode) => {
      const r = replica(mode);
      r.raiseAt('reject-hook', { times: Infinity });
      const tail = [dropped(1), earlier(2, { a: 7 }), dropped(3)];
      const threw = thrownBy(() => r.sync.restore(tail, 3));
      r.disarm();
      return { r, threw };
    },
    promises: {
      'the restore throws that raise, and the hook is told of no other': ({
        r,
        threw,
      }) => {
        expect(r.raises).toHaveLength(1);
        expect(threw).toBe(r.raises[0]);
        expect(r.rejected).toEqual([1]);
      },
      'the tail is in, and the next write goes out above it': ({ r }) => {
        expect(r.shown()).toEqual({ ...START(), a: 7 });
        expect(r.sync.watermark()).toEqual({ me: 3 });
        r.write({ b: 2 });
        r.sync.flush();
        expectTold(r, [[4, { b: 2 }]]);
      },
    },
  });

  scenario({
    name: 'the hook hands the replica an envelope',
    modes: BOTH,
    run: (mode) => {
      const r = replica(mode);
      r.arm('reject-hook', () => r.receive(envelope(1, { c: 4 }, { p: 10 })));
      const tail = [dropped(1), earlier(2, { a: 7 })];
      return { r, threw: thrownBy(() => r.sync.restore(tail, 2)) };
    },
    promises: {
      'it is taken, beside the tail': ({ r, threw }) => {
        expect(threw).toBeUndefined();
        expect(r.shown()).toEqual({ ...START(), a: 7, c: 4 });
        expect(r.sync.watermark()).toEqual({ me: 2, q: 1 });
      },
    },
  });

  for (const [what, tail, fold] of [
    [
      'a fold raises',
      [dropped(1), earlier(2, { a: 7 }), earlier(3, { a: 8 })],
      true,
    ],
    [
      'the tail leaves no version',
      [dropped(1), earlier(HIGH, { a: 7 }, 0, 1000)],
      false,
    ],
  ] as const)
    scenario({
      name: `a restore drops an envelope, and ${what}`,
      modes: BOTH,
      unarmed: true,
      run: (mode) => {
        const r = replica(mode);
        if (fold) r.raiseAt('fold');
        return { r, threw: thrownBy(() => r.sync.restore(tail)) };
      },
      promises: {
        'the restore raises, and the hook is told of nothing': ({
          r,
          threw,
        }) => {
          expect(threw).toBeInstanceOf(Error);
          expect(r.rejected).toEqual([]);
        },
      },
    });

  scenario({
    name: 'a dropped envelope has nothing but its protocol',
    modes: BOTH,
    unarmed: true,
    run: (mode) => {
      const r = replica(mode);
      const tail = [{ proto: 3 } as OpEnvelope, earlier(2, { a: 7 })];
      return { r, threw: thrownBy(() => r.sync.restore(tail, 2)) };
    },
    promises: {
      'it is told, and the rest of the tail is in': ({ r, threw }) => {
        expect(threw).toBeUndefined();
        expect(r.rejected).toHaveLength(1);
        expect(r.shown()).toEqual({ ...START(), a: 7 });
      },
    },
  });
});

describe('what a call is handed is read once', () => {
  /** `env`, and the name of each field that is read, in order. */
  const watched = (env: OpEnvelope) => {
    const reads: PropertyKey[] = [];
    return {
      reads,
      env: new Proxy(env, {
        get: (of, key) => {
          reads.push(key);
          return Reflect.get(of, key);
        },
      }),
    };
  };
  type Answering = (r: Replica, env: OpEnvelope) => OpEnvelope;
  const again =
    <K extends keyof OpEnvelope>(key: K, answer: OpEnvelope[K]): Answering =>
    (r, env) =>
      readingAsks(r, env, key, answer);
  const inStamp =
    (key: keyof Hlc): Answering =>
    (r, env) => ({ ...env, hlc: readingAsks(r, env.hlc, key, 9000) });
  const AGAIN: readonly (readonly [string, Answering])[] = [
    ['protocol', again('proto', 1)],
    ['instance', again('instance', 'other')],
    ['origin', again('origin', 'x')],
    ['writer', again('writer', 'x')],
    ['version', again('version', 2)],
    ['stamp', again('hlc', { p: 9000, l: 0 })],
    ['time in its stamp', inStamp('p')],
    ['count in its stamp', inStamp('l')],
    ['policy version', again('policyVersion', 5)],
    ['list of ops', again('ops', [])],
    ['seed mark', again('seed', true)],
    [
      'schema version',
      (r, env) =>
        readingAsks<OpEnvelope & { schemaVersion?: number }, 'schemaVersion'>(
          r,
          { ...env, schemaVersion: undefined },
          'schemaVersion',
          1.5,
        ),
    ],
  ];
  for (const [method, origin, call] of [
    ['receive', 'q', (r, env) => r.sync.receive(env)],
    ['restore', 'me', (r, env) => r.sync.restore([env], 1)],
    [
      'hydrate, as a pending one,',
      'me',
      (r, env) => r.sync.hydrate(checkpoint(), [env]),
    ],
  ] as readonly (readonly [
    string,
    string,
    (r: Replica, env: OpEnvelope) => void,
  ])[])
    for (const [what, answering] of AGAIN) {
      const plain = envelope(1, { a: 7 }, { p: 10, origin });
      scenario({
        name: `an envelope handed to ${method} answers another ${what} when it is asked again`,
        modes: BOTH,
        run: (mode) => {
          const r = replica(mode);
          r.arm('getter', () => undefined, { times: Infinity });
          const env = answering(r, plain);
          return { r, threw: thrownBy(() => call(r, env)) };
        },
        promises: {
          'it is asked once, also when a later write goes out': ({ r }) => {
            expect(r.met()).toBe(1);
            r.write({ a: 1 });
            r.sync.flush();
            expect(r.met()).toBe(1);
          },
          'the register, the number and the stamp are those of the first answer':
            ({ r, threw }) => {
              expect(threw).toBeUndefined();
              expect(
                r.sync.liveAt(['a']).map((s) => [s.origin, s.hlc, s.value]),
              ).toEqual([[origin, plain.hlc, 7]]);
              expect(r.sync.watermark()).toEqual({ [origin]: 1 });
              expect(r.sync.appliedFrontier()).toEqual({ [origin]: plain.hlc });
            },
          'a peer that holds the envelope takes the next write on top of it': ({
            r,
          }) => {
            r.write({ a: 1 });
            r.sync.flush();
            expect(peerWith([plain, ...r.heard[0]]).shown()).toEqual({
              ...START(),
              a: 1,
            });
          },
        },
      });
    }

  for (const [what, extra] of [
    ['a seed mark on a write that is none', { seed: true }],
    ['a schema version that is no whole number', { schemaVersion: 1.5 }],
  ] as const)
    scenario({
      name: `an envelope handed to receive has ${what}`,
      modes: BOTH,
      unarmed: true,
      run: (mode) => {
        const r = replica(mode);
        r.receive({ ...envelope(1, { a: 7 }, { p: 10 }), ...extra });
        return { r };
      },
      promises: {
        'it is rejected, and nothing of it is taken': ({ r }) => {
          expect(r.rejected).toEqual([1]);
          expect(r.sync.watermark()).toEqual({});
          expect(r.shown()).toEqual(START());
        },
      },
      rests: true,
    });

  // the version is read by the hook of these scenarios, not by the replica
  for (const [what, env, call, reads] of [
    [
      'of another protocol, dropped by a restore',
      { ...earlier(1, { c: 6 }), proto: 1 },
      (r, env) => r.sync.restore([env], 1),
      ['proto', 'version'],
    ],
    [
      'with a broken stamp, refused by a receive',
      { ...envelope(1, { a: 7 }, { p: 10 }), hlc: null as unknown as Hlc },
      (r, env) => r.sync.receive(env),
      [
        'proto',
        'origin',
        'instance',
        'writer',
        'version',
        'hlc',
        'policyVersion',
        'ops',
        'seed',
        'schemaVersion',
        'version',
      ],
    ],
  ] as readonly (readonly [
    string,
    OpEnvelope,
    (r: Replica, env: OpEnvelope) => void,
    readonly string[],
  ])[])
    scenario({
      name: `an envelope ${what}`,
      modes: BOTH,
      run: (mode) => {
        const r = replica(mode);
        const handed = watched(env);
        let told: unknown;
        r.arm('reject-hook', (env) => {
          told = env;
        });
        call(r, handed.env);
        return { r, handed, told };
      },
      promises: {
        '`onReject` is called with the very object that was handed': ({
          handed,
          told,
        }) => expect(told).toBe(handed.env),
        'nothing of it is read a second time': ({ handed }) =>
          expect([...handed.reads].sort()).toEqual([...reads].sort()),
      },
    });

  for (const [what, proto] of [
    ['', OP_PROTO_VERSION],
    [' of another protocol', 1],
  ] as const)
    scenario({
      name: `an own envelope${what} comes back`,
      modes: BOTH,
      unarmed: true,
      run: (mode) => {
        const r = replica(mode);
        const before = r.held();
        const echo = watched({ ...earlier(1, { a: 7 }), proto });
        const warn = vi.spyOn(console, 'warn').mockReturnValue(undefined);
        try {
          r.sync.receive(echo.env);
          return { r, before, echo, warned: warn.mock.calls };
        } finally {
          warn.mockRestore();
        }
      },
      promises: {
        'it is ignored without a word': ({ r, before, warned }) => {
          expect(r.held()).toEqual(before);
          expect(r.shown()).toEqual(START());
          expect(r.rejected).toEqual([]);
          expect(warned).toEqual([]);
        },
        'only its protocol and its origin are read, each once': ({ echo }) =>
          expect([...echo.reads].sort()).toEqual(['origin', 'proto']),
      },
      rests: true,
    });

  scenario({
    name: 'the clock handed to a restore answers another time when it is asked again',
    modes: BOTH,
    run: (mode) => {
      const r = replica(mode);
      r.arm('getter', () => undefined, { times: Infinity });
      const clock = readingAsks(r, { p: 5000, l: 0 }, 'p', 1);
      r.sync.restore([earlier(1, { a: 7 })], 1, undefined, clock);
      r.write({ b: 1 });
      r.sync.flush();
      return { r };
    },
    promises: {
      'it is asked once, and the next write is stamped after what it answered':
        ({ r }) => {
          expect(r.met()).toBe(1);
          expect(r.sync.lastStamp()?.p).toBe(5000);
        },
    },
  });

  scenario({
    name: 'the option of an emission answers a bump when it is asked again',
    modes: BOTH,
    run: (mode) => {
      const r = replica(mode);
      r.arm('getter', () => undefined);
      r.emit({ a: 7 }, readingAsks(r, { bump: false }, 'bump', true));
      return { r };
    },
    promises: {
      'it goes out without one': ({ r }) =>
        expect(r.heard[0].map((env) => env.ops[0].epoch)).toEqual([0]),
    },
    rests: true,
  });

  scenario({
    name: 'a getter on the options of an emission destroys the replica',
    modes: BOTH,
    run: (mode) => {
      const r = replica(mode);
      const before = r.held();
      r.arm('getter', () => r.sync.destroy());
      const options = readingAsks(r, { bump: true }, 'bump');
      return { r, before, threw: thrownBy(() => r.emit({ a: 7 }, options)) };
    },
    promises: {
      "the destroy is refused: the emission raises an error of the replica's own":
        ({ threw }) => expectOwnError(threw),
      'the value is neither shown nor held': ({ r, before }) => {
        expect(r.shown()).toEqual(START());
        expect(r.held()).toEqual(before);
      },
      'the replica lives, and its next write goes out': ({ r }) => {
        r.write({ b: 1 });
        r.sync.flush();
        expectTold(r, [[1, { b: 1 }]]);
      },
    },
    rests: true,
  });
});

describe('a shape that is refused is not handed on as one that is accepted', () => {
  const callable = <X extends object>(of: X): X =>
    Object.assign(() => undefined, of);
  const from = (origin: string): OpEnvelope =>
    envelope(1, { a: 7 }, { p: 10, origin });
  const withCallableStamp = (origin: string): OpEnvelope => ({
    ...from(origin),
    hlc: callable({ p: 10, l: 0 }),
  });

  for (const [what, env, reason] of [
    ['whose stamp is callable', withCallableStamp('q'), 'hlc'],
    ['that is callable', callable(from('q')), 'envelope'],
  ] as const)
    scenario({
      name: `receive is handed an envelope ${what}`,
      modes: BOTH,
      unarmed: true,
      run: (mode) => {
        const r = replica(mode);
        const before = r.held();
        r.receive(env);
        return { r, before };
      },
      promises: {
        'it is refused with the reason `validateEnvelope` gives': ({ r }) => {
          expect(validateEnvelope(env)).toBe(reason);
          expect(r.reasons).toEqual([reason]);
        },
        'nothing of it is taken': ({ r, before }) => {
          expect(r.held()).toEqual(before);
          expect(r.shown()).toEqual(START());
        },
      },
      rests: true,
    });

  scenario({
    name: 'receive is handed an envelope whose stamp is an instance of a class',
    modes: BOTH,
    unarmed: true,
    run: (mode) => {
      class Stamp {
        readonly p = 10;
        readonly l = 0;
      }
      const r = replica(mode);
      r.sync.receive({ ...from('q'), hlc: new Stamp() });
      return { r };
    },
    promises: {
      'it is taken, and the register holds the stamp as a plain record': ({
        r,
      }) => {
        expect(live(r, 'a')).toEqual([['q', 7]]);
        expect(r.sync.liveAt(['a']).map((s) => s.hlc)).toStrictEqual([
          { p: 10, l: 0 },
        ]);
      },
    },
  });

  scenario({
    name: 'a restore is handed an envelope whose stamp is callable',
    modes: BOTH,
    unarmed: true,
    run: (mode) => {
      const r = replica(mode);
      const before = r.held();
      const tail = [earlier(1, { b: 8 }), withCallableStamp('me')];
      return { r, before, threw: thrownBy(() => r.sync.restore(tail, 2)) };
    },
    promises: {
      'the call throws, and nothing of the tail is shown or held': ({
        r,
        before,
        threw,
      }) => {
        expect(threw).toBeInstanceOf(Error);
        expect(r.shown()).toEqual(START());
        expect(r.held()).toEqual(before);
      },
      'the replica has ended': ({ r }) => expectEnded(r),
    },
  });

  scenario({
    name: 'a hydrate is handed a pending envelope whose stamp is callable',
    modes: BOTH,
    unarmed: true,
    run: (mode) => {
      const r = replica(mode);
      r.receive(envelope(1, { b: 5 }, { p: 5 }));
      const before = r.held();
      const threw = thrownBy(() =>
        r.sync.hydrate(checkpoint(), [withCallableStamp('me')]),
      );
      return { r, before, threw };
    },
    promises: {
      'the call throws, and the replica is as it was': ({
        r,
        before,
        threw,
      }) => {
        expect(threw).toBeInstanceOf(Error);
        expect(r.held()).toEqual(before);
        expect(r.shown()).toEqual({ ...START(), b: 5 });
      },
    },
    rests: true,
  });
});

describe('a hydrate is handed a pending envelope of another protocol', () => {
  const pending: readonly OpEnvelope[] = [
    earlier(2, { b: 8 }),
    { ...earlier(3, { a: 7 }), proto: OP_PROTO_VERSION - 1 },
  ];
  const seenUpTo = (version: number): OpSyncCheckpoint<Doc> =>
    checkpoint(
      ...Array.from({ length: version }, (_, i) =>
        earlier(i + 1, { c: i + 1 }),
      ),
    );

  scenario({
    name: 'the checkpoint does not cover it',
    modes: BOTH,
    unarmed: true,
    run: (mode) => {
      const r = replica(mode);
      r.receive(envelope(1, { b: 5 }, { p: 5 }));
      const before = r.held();
      const threw = thrownBy(() => r.sync.hydrate(seenUpTo(1), pending));
      return { r, before, threw };
    },
    promises: {
      "the call raises an error of the replica's own, which names both protocols":
        ({ threw }) => {
          expectOwnError(threw);
          const { message } = threw as Error;
          expect(message).toContain(`protocol ${OP_PROTO_VERSION - 1}`);
          expect(message).toContain(`protocol ${OP_PROTO_VERSION}`);
          expect(message).toContain('Nothing was taken');
        },
      'the replica is as it was': ({ r, before }) => {
        expect(r.held()).toEqual(before);
        expect(r.shown()).toEqual({ ...START(), b: 5 });
      },
    },
    rests: true,
  });

  scenario({
    name: 'the checkpoint covers it',
    modes: BOTH,
    unarmed: true,
    run: (mode) => {
      const r = replica(mode);
      const threw = thrownBy(() => r.sync.hydrate(seenUpTo(3), pending));
      return { r, threw };
    },
    promises: {
      'it is left out, and the checkpoint is loaded': ({ r, threw }) => {
        expect(threw).toBeUndefined();
        expect(r.shown()).toEqual({ ...START(), c: 3 });
        expect(r.sync.watermark()).toEqual({ me: 3 });
      },
    },
  });
});

describe('rule 9: destroy tells all of what is queued, and then throws', () => {
  scenario({
    name: 'destroy with two writes queued',
    modes: EFFECT,
    unarmed: true,
    run: (mode) => {
      const r = replica(mode);
      queueTwo(r);
      return { r, threw: thrownBy(() => r.sync.destroy()) };
    },
    promises: {
      'both subscribers hear both': ({ r, threw }) => {
        expect(threw).toBeUndefined();
        expectTold(r, TWO);
      },
      'the replica has ended': ({ r }) => expectEnded(r),
    },
  });

  for (const times of [1, 2])
    scenario({
      name: `destroy with two writes queued, and a subscriber raises on ${times === 1 ? 'the first' : 'each'}`,
      modes: EFFECT,
      run: (mode) => {
        const r = replica(mode);
        queueTwo(r);
        r.raiseAt('first-subscriber', { times });
        return { r, threw: thrownBy(() => r.sync.destroy()) };
      },
      promises: {
        'both subscribers hear both': ({ r }) => expectTold(r, TWO),
        'it throws the first raise': ({ r, threw }) =>
          expect(threw).toBe(r.raises[0]),
        'the replica has ended': ({ r }) => expectEnded(r),
      },
    });

  /** The first subscriber destroys the replica as it is told of version 1; the second raises on each. */
  const endedAsTold = (r: Replica) => {
    let destroyThrew: unknown;
    r.arm('first-subscriber', () => {
      r.raiseAt('second-subscriber', { times: Infinity });
      destroyThrew = thrownBy(() => r.sync.destroy());
    });
    const threw = thrownBy(() => r.sync.flush());
    return { r, threw, destroyThrew };
  };
  scenario({
    name: 'a subscriber destroys the replica as it is told of the only write, and the other raises',
    modes: BOTH,
    run: (mode) => {
      const r = replica(mode);
      r.write({ a: 1 });
      return endedAsTold(r);
    },
    promises: {
      'the flush that began the telling throws the raise, and destroy throws nothing':
        ({ r, threw, destroyThrew }) => {
          expect(r.raises).toHaveLength(1);
          expect(threw).toBe(r.raises[0]);
          expect(destroyThrew).toBeUndefined();
        },
      'both hear the write once': ({ r }) => expectTold(r, [[1, { a: 1 }]]),
      'the replica has ended': ({ r }) => expectEnded(r),
    },
  });
  scenario({
    name: 'a subscriber destroys the replica as it is told of the first of two writes, and the other raises on each',
    modes: EFFECT,
    run: (mode) => {
      const r = replica(mode);
      queueTwo(r);
      return endedAsTold(r);
    },
    promises: {
      'the flush throws the raise about the first, destroy the one about the second':
        ({ r, threw, destroyThrew }) => {
          expect(r.raises).toHaveLength(2);
          expect(threw).toBe(r.raises[0]);
          expect(destroyThrew).toBe(r.raises[1]);
        },
      'both subscribers hear both': ({ r }) => expectTold(r, TWO),
      'the replica has ended': ({ r }) => expectEnded(r),
    },
  });

  // a scope a subscriber opens then still runs its body, and nothing of it is taken up
  for (const [what, call, wrote] of [
    ['emits', (r: Replica) => r.emit({ b: 9 }), false],
    [
      'writes and flushes',
      (r: Replica) => (r.write({ b: 9 }), r.sync.flush()),
      true,
    ],
    ['seeds', (r: Replica) => r.sync.seed(), false],
    [
      'hands it an envelope',
      (r: Replica) => r.receive(envelope(3, { b: 9 }, { p: 30 })),
      false,
    ],
    [
      'opens a scope that writes',
      (r: Replica) => r.sync.override(() => r.write({ b: 9 })),
      true,
    ],
  ] as const)
    scenario({
      name: `a subscriber ${what} as destroy tells it`,
      modes: EFFECT,
      run: (mode) => {
        const r = replica(mode);
        r.write({ a: 1 });
        r.receive(envelope(1, { c: 1 }, { p: 1 }));
        const before = r.held();
        r.arm('first-subscriber', () => call(r));
        const threw = thrownBy(() => r.sync.destroy());
        return { r, before, threw };
      },
      promises: {
        'nothing of it is taken up': ({ r, before }) => {
          expect(r.held()).toEqual(before);
          expect(r.shown()).toEqual({ a: 1, b: wrote ? 9 : 0, c: 1 });
        },
        'the queued write is told, and nothing after it': ({ r }) =>
          expectTold(r, [[1, { a: 1 }]]),
      },
    });
});

describe('rule 1: a set that changes nothing the diff can see', () => {
  /** Equal by its values, with numbers rounded down: 0 and 0.5 are called equal, and differ. */
  const same = (a: Doc, b: Doc): boolean => {
    const rounded = (doc: Doc): string =>
      JSON.stringify(doc, (_, v) =>
        typeof v === 'number' ? Math.floor(v) : v,
      );
    return rounded(a) === rounded(b);
  };
  const CALLS: readonly (readonly [
    string,
    (r: Replica, a: number) => void,
    Readonly<Record<string, number>>,
    string,
  ])[] = [
    ['an emitOps', (r, a) => r.emit({ a }), { me: 1 }, 'me'],
    [
      'a receive',
      (r, a) => r.receive(envelope(1, { a }, { p: 10 })),
      { q: 1 },
      'q',
    ],
    [
      'a hydrate',
      (r, a) => {
        const env = envelope(1, { a }, { p: 10 });
        r.sync.hydrate(checkpoint(env));
      },
      { q: 1 },
      'q',
    ],
    [
      'a restore',
      (r, a) => r.sync.restore([earlier(3, { a })], 3),
      { me: 3 },
      'me',
    ],
  ];
  for (const [what, call, numbers, origin] of CALLS) {
    scenario({
      name: `${what} of the value shown, on a document that calls equal values equal`,
      modes: BOTH,
      run: (mode) => {
        const r = replica(mode, { same });
        const was = untracked(r.source);
        return { r, was, threw: thrownBy(() => call(r, 0)) };
      },
      promises: {
        'the call raises nothing': ({ threw }) => expect(threw).toBeUndefined(),
        'the registers hold it, and its number is taken': ({ r }) => {
          expect(live(r, 'a')).toEqual([[origin, 0]]);
          expect(r.sync.watermark()).toEqual(numbers);
        },
        'the document stays as it is, and nothing is pending or waits': ({
          r,
          was,
        }) => {
          expect(untracked(r.source)).toBe(was);
          expect(r.sync.behind()).toBe(false);
        },
        'the next write goes out alone, as the next version': ({ r }) => {
          r.write({ b: 1 });
          r.sync.flush();
          expect(told(r, 0).at(-1)).toEqual([
            (numbers['me'] ?? 0) + 1,
            { b: 1 },
          ]);
        },
      },
    });

    scenario({
      name: `${what} of another value, on a document that calls it equal to the one shown`,
      modes: BOTH,
      run: (mode) => {
        const r = replica(mode, { same });
        return { r, threw: thrownBy(() => call(r, 0.5)) };
      },
      promises: {
        "the call raises an error of the replica's own": ({ threw }) =>
          expectOwnError(threw),
        'nothing of it is held or shown': ({ r }) => {
          expect(live(r, 'a')).toEqual([]);
          expect(r.sync.watermark()).toEqual({});
          expect(r.shown()).toEqual(START());
        },
      },
    });
  }
});

describe('a hook that is told of a gap', () => {
  const [third, fourth] = [3, 4].map((version) =>
    envelope(version, { a: 87 + version }, { p: 10 * version }),
  );
  scenario({
    name: 'it hands the replica that envelope and the one after it',
    modes: BOTH,
    run: (mode) => {
      const r = replica(mode);
      r.receive(envelope(1, { a: 5 }, { p: 10 }));
      r.arm('gap-hook', () => {
        r.receive(third);
        r.receive(fourth);
      });
      return { r, threw: thrownBy(() => r.sync.receive(third)) };
    },
    promises: {
      'the number stays that of the last one taken': ({ r, threw }) => {
        expect(threw).toBeUndefined();
        expect(r.sync.watermark()).toEqual({ q: 4 });
        expect(r.shown()['a']).toBe(91);
      },
    },
    rests: true,
  });
});

describe('rule 9: a replica that has ended is not behind', () => {
  for (const [what, end] of [
    ['a destroy', (r: Replica) => r.sync.destroy()],
    [
      'a restore that took nothing',
      (r: Replica) => {
        r.raiseAt('observe');
        thrownBy(() => r.sync.restore([earlier(3, { b: 7 })], 3));
      },
    ],
  ] as const)
    scenario({
      name: `${what}, while an edit is pending`,
      modes: BOTH,
      unarmed: true,
      run: (mode) => {
        const r = replica(mode);
        r.write({ a: 1 });
        const pending = r.sync.behind();
        end(r);
        return { r, pending };
      },
      promises: {
        '`behind` read true before it and reads false after it': ({
          r,
          pending,
        }) => {
          expect(pending).toBe(true);
          expect(r.sync.behind()).toBe(false);
        },
        '`behind` stays false after a later write': ({ r }) => {
          r.write({ b: 2 });
          expect(r.sync.behind()).toBe(false);
        },
      },
    });
});

/**
 * What a call that raised could not take back is owed, and so is what it is while the document
 * cannot be read. The histories come from use a reader would call ordinary: a structural `equal`, one
 * read that raises, a replica destroyed in a scope, a receive or a restore after a failed call.
 */
describe('rule 10: what a call could not take back, and a document that cannot be read', () => {
  /** An `override` writes `values`, and the clock raises on them once it ran `act`. */
  const fails = (r: Replica, values: Doc, act: () => void): void => {
    const error = new ArmedRaise('the clock raised');
    r.arm('next', () => {
      act();
      throw error;
    });
    expect(thrownBy(() => r.sync.override(() => r.write(values)))).toBe(error);
  };
  /**
   * As `fails`, and the document cannot be read from the set back on. It takes that set, and a
   * watcher raises, or it does not take it.
   */
  const failsUnread = (r: Replica, values: Doc, takes: boolean): void =>
    fails(r, values, () =>
      r.arm(takes ? 'document-watcher' : 'equal', () => {
        r.failReads(Infinity);
        if (takes) throw new ArmedRaise('the watcher raised');
        r.refuseSets(1);
      }),
    );
  /** As `fails`, and the document calls the `shown` value of `key` and the `owed` one equal. */
  const failsAndKeeps = (
    r: Replica,
    values: Doc,
    key: string,
    shown: unknown,
    owed: unknown,
  ): void =>
    fails(r, values, () =>
      r.callsEqual((a, b) => structEq(a[key], shown) && structEq(b[key], owed)),
    );
  const letsGo = (r: Replica): void => {
    r.callsEqual(undefined);
    r.sync.flush();
  };
  /** The epochs of what the first subscriber heard: above 0 is a bump. */
  const epochs = (r: Replica): number[] =>
    r.heard[0].flatMap((env) => env.ops.map((op) => op.epoch));
  /** After a restore: at rest, and a peer that was handed the tail as well shows the same. */
  const restsWith =
    (...tail: readonly OpEnvelope[]) =>
    ({ r }: Ran): void => {
      r.sync.flush();
      expect(r.sync.behind()).toBe(false);
      expect(peerWith([...tail, ...r.heard[0]]).shown()).toEqual(r.shown());
    };
  const settledAs = (r: Replica, shown: Doc): void => {
    expect(r.shown()).toEqual(shown);
    expect(r.sync.settled()).toBe(true);
  };

  scenario({
    name: 'a set back holds, and the two reads after it raise',
    modes: BOTH,
    run: (mode) => {
      const r = replica(mode);
      fails(r, { a: 1 }, () => r.arm('equal', () => r.failReads(2)));
      return { r };
    },
    promises: {
      'the document is as before the call': ({ r }) => settledAs(r, START()),
      'the same value written by the app goes out whole': ({ r }) => {
        r.write({ a: 1, b: 2 });
        r.sync.flush();
        expectTold(r, [[1, { a: 1, b: 2 }]]);
      },
    },
    rests: true,
  });

  scenario({
    name: 'a set back is stopped by an `equal` that raises, and the two reads after it raise',
    modes: BOTH,
    run: (mode) => {
      const r = replica(mode);
      fails(r, { a: 1, b: 2 }, () =>
        r.arm('equal', () => {
          r.failReads(2);
          throw new ArmedRaise('the `equal` raised');
        }),
      );
      return { r };
    },
    promises: {
      'the document is set right as the call ends': ({ r }) =>
        settledAs(r, START()),
      'the app takes one value back, and the other is not sent': ({ r }) => {
        r.write({ a: 0 });
        r.sync.flush();
        settledAs(r, START());
        expectTold(r, []);
      },
    },
    rests: true,
  });

  scenario({
    name: 'the clock writes in a flush of a body, each set back is refused, and nothing can be read until the scope has ended',
    modes: BOTH,
    run: (mode) => {
      const r = replica(mode);
      const threw = thrownBy(() =>
        r.sync.override(() => {
          r.write({ a: 1 });
          r.arm('next', () => {
            r.write({ d: 4 });
            r.callsEqual((a, b) => a['d'] === 4 && b['d'] === undefined);
            r.arm('equal', () => r.failReads(Infinity));
          });
          thrownBy(() => r.sync.flush());
        }),
      );
      r.readsAgain();
      return { r, threw };
    },
    promises: {
      'the call raises, and says it is not known what is shown': ({
        r,
        threw,
      }) => {
        expectOwnError(threw);
        expect(r.sync.settled()).toBe(false);
      },
      'neither the write of the body nor that of the clock is sent': ({
        r,
      }) => {
        r.sync.flush();
        expectTold(r, []);
        letsGo(r);
        settledAs(r, START());
        expectTold(r, []);
      },
      'one clean flush later it is at rest': ({ r }) => {
        letsGo(r);
        expectAtRest(r);
      },
    },
  });

  for (const takes of [true, false]) {
    const what = takes ? 'held' : 'was refused';
    scenario({
      name: `a restore, once a document can be read again whose set back ${what}`,
      modes: BOTH,
      run: (mode) => {
        const r = replica(mode);
        failsUnread(r, { a: 1 }, takes);
        r.readsAgain();
        r.sync.restore([earlier(1, { b: 5 })], 1);
        return { r };
      },
      promises: {
        'the document shows the tail, and nothing of the call that raised': ({
          r,
        }) => settledAs(r, { ...START(), b: 5 }),
        'nothing is sent': ({ r }) => {
          r.sync.flush();
          expectTold(r, []);
        },
        'one clean flush later it is at rest': restsWith(earlier(1, { b: 5 })),
      },
    });
    scenario({
      name: `a restore of the place the call wrote, once a document can be read again whose set back ${what}`,
      modes: BOTH,
      run: (mode) => {
        const r = replica(mode);
        failsUnread(r, { a: 1 }, takes);
        r.readsAgain();
        r.sync.restore([earlier(1, { a: 5 })], 1);
        return { r };
      },
      promises: {
        'the value of the tail is shown, and no older one is sent over it': ({
          r,
        }) => {
          settledAs(r, { ...START(), a: 5 });
          r.sync.flush();
          expectTold(r, []);
        },
        'one clean flush later it is at rest': restsWith(earlier(1, { a: 5 })),
      },
    });
    scenario({
      name: `a hydrate, once a document can be read again whose set back ${what}`,
      modes: BOTH,
      run: (mode) => {
        const r = replica(mode);
        failsUnread(r, { a: 1 }, takes);
        r.readsAgain();
        const env = envelope(1, { b: 5 }, { p: 10 });
        r.sync.hydrate(checkpoint(env));
        return { r, env };
      },
      promises: {
        'the document shows the checkpoint alone, and nothing is sent': ({
          r,
          env,
        }) => {
          settledAs(r, { ...START(), b: 5 });
          r.sync.flush();
          expectTold(r, []);
          expect(peerWith([env]).shown()).toEqual(r.shown());
        },
      },
    });
    scenario({
      name: `a write of the app and then a hydrate, once a document can be read again whose set back ${what}`,
      modes: BOTH,
      run: (mode) => {
        const r = replica(mode);
        failsUnread(r, { a: 1 }, takes);
        r.readsAgain();
        r.sync.flush();
        r.write({ c: 3 });
        const env = envelope(1, { b: 5 }, { p: 10 });
        r.sync.hydrate(checkpoint(env));
        return { r, env };
      },
      promises: {
        'the write of the app stays and goes out, and it alone': ({
          r,
          env,
        }) => {
          settledAs(r, { ...START(), b: 5, c: 3 });
          r.sync.flush();
          expectTold(r, [[1, { c: 3 }]]);
          expect(peerWith([env, ...r.heard[0]]).shown()).toEqual(r.shown());
        },
      },
    });
  }

  scenario({
    name: 'a restore, while the document still cannot be read',
    modes: BOTH,
    run: (mode) => {
      const r = replica(mode);
      failsUnread(r, { a: 1 }, false);
      const before = r.held();
      const threw = thrownBy(() => r.sync.restore([earlier(1, { b: 5 })], 1));
      r.readsAgain();
      return { r, before, threw };
    },
    promises: {
      'the call raises, and nothing of the tail was taken': ({
        r,
        before,
        threw,
      }) => {
        expect(threw).toBeInstanceOf(ArmedRaise);
        expect(r.held()).toEqual(before);
      },
      'the replica has ended, so nothing is owed any more': ({ r }) => {
        expect(r.sync.settled()).toBe(true);
        expectEnded(r);
      },
      'nothing is sent': ({ r }) => {
        r.sync.flush();
        expectTold(r, []);
      },
    },
  });

  scenario({
    name: 'a hydrate, while the document still cannot be read',
    modes: BOTH,
    run: (mode) => {
      const r = replica(mode);
      failsUnread(r, { a: 1 }, false);
      const before = r.held();
      const state = checkpoint(envelope(1, { b: 5 }, { p: 10 }));
      const threw = thrownBy(() => r.sync.hydrate(state));
      const settled = r.sync.settled();
      r.readsAgain();
      return { r, before, threw, state, settled };
    },
    promises: {
      'the call raises, and nothing of the checkpoint was taken': ({
        r,
        before,
        threw,
        settled,
      }) => {
        expect(threw).toBeInstanceOf(ArmedRaise);
        expect(r.held()).toEqual(before);
        expect(settled).toBe(false);
      },
      'the same checkpoint is taken once it can be read': ({ r, state }) => {
        r.sync.hydrate(state);
        settledAs(r, { ...START(), b: 5 });
        r.sync.flush();
        expectTold(r, []);
      },
    },
    rests: true,
  });

  scenario({
    name: 'a restore, while the document keeps what is left shown',
    modes: BOTH,
    run: (mode) => {
      const r = replica(mode);
      failsAndKeeps(r, { a: 1 }, 'a', 1, 0);
      r.sync.restore([earlier(1, { b: 5 })], 1);
      return { r };
    },
    promises: {
      'the tail is shown beside it, and it is still owed': ({ r }) => {
        expect(r.shown()).toEqual({ ...START(), a: 1, b: 5 });
        expect(r.sync.settled()).toBe(false);
        expect(r.sync.snapshot().root).toEqual({ ...START(), b: 5 });
      },
      'it is not sent, and the first call after the document lets go sets it right':
        ({ r }) => {
          r.sync.flush();
          expect(r.shown()).toEqual({ ...START(), a: 1, b: 5 });
          letsGo(r);
          settledAs(r, { ...START(), b: 5 });
          expectTold(r, []);
        },
    },
  });

  scenario({
    name: 'a restore of another value at the place that is left shown',
    modes: BOTH,
    run: (mode) => {
      const r = replica(mode);
      failsAndKeeps(r, { a: 1 }, 'a', 1, 0);
      r.sync.restore([earlier(1, { a: 5 })], 1);
      return { r };
    },
    promises: {
      'it is shown, and from the next call on nothing is owed': ({ r }) => {
        expect(r.shown()).toEqual({ ...START(), a: 5 });
        r.sync.flush();
        settledAs(r, { ...START(), a: 5 });
        expectTold(r, []);
      },
      'one clean flush later it is at rest': restsWith(earlier(1, { a: 5 })),
    },
  });

  scenario({
    name: 'a hydrate with another value at the place that is left shown',
    modes: BOTH,
    run: (mode) => {
      const r = replica(mode);
      failsAndKeeps(r, { a: 1 }, 'a', 1, 0);
      r.sync.hydrate(checkpoint(envelope(1, { a: 5 }, { p: 10 })));
      return { r };
    },
    promises: {
      'the document shows the checkpoint, and nothing is owed': ({ r }) => {
        settledAs(r, { ...START(), a: 5 });
        r.sync.flush();
        expectTold(r, []);
      },
    },
  });

  scenario({
    name: 'a hydrate with the value the document calls equal to the one left shown',
    modes: BOTH,
    run: (mode) => {
      const r = replica(mode);
      failsAndKeeps(r, { a: 1 }, 'a', 1, 0);
      const before = r.held();
      const state = checkpoint(envelope(1, { b: 5 }, { p: 10 }));
      const threw = thrownBy(() => r.sync.hydrate(state));
      return { r, before, state, threw };
    },
    promises: {
      'the call raises, nothing was taken, and it is still owed': ({
        r,
        before,
        threw,
      }) => {
        expectOwnError(threw);
        expect(r.held()).toEqual(before);
        expect(r.shown()).toEqual({ ...START(), a: 1 });
        expect(r.sync.settled()).toBe(false);
      },
      'the same checkpoint is taken once the document lets go': ({
        r,
        state,
      }) => {
        r.callsEqual(undefined);
        r.sync.hydrate(state);
        settledAs(r, { ...START(), b: 5 });
        r.sync.flush();
        expectTold(r, []);
      },
    },
  });

  scenario({
    name: 'by value: a write of a subscriber waits as the scope stops, and the body leaves the same values in a new object',
    modes: BOTH,
    run: (mode) => {
      const r = replica(mode);
      r.callsEqual(structEq);
      r.arm('first-subscriber', () => {
        r.write({ b: 2 });
        r.raiseAt('next');
      });
      const threw = thrownBy(() =>
        r.sync.override(() => {
          r.write({ a: 1 });
          thrownBy(() => r.sync.flush());
          r.write({ c: 3 });
          r.write({ c: 0 });
        }),
      );
      return { r, threw };
    },
    promises: {
      'the call throws what stopped the scope': ({ r, threw }) => {
        expect(r.raises).toHaveLength(1);
        expect(threw).toBe(r.raises[0]);
      },
      'the write of the subscriber stays, and goes out plain': ({ r }) => {
        r.sync.flush();
        settledAs(r, { ...START(), a: 1, b: 2 });
        expectTold(r, [
          [1, { a: 1 }],
          [2, { b: 2 }],
        ]);
        expect(epochs(r)).toEqual([1, 0]);
      },
    },
    rests: true,
  });

  scenario({
    name: 'by value: a watcher writes another value over a receive, and then the received one',
    modes: BOTH,
    run: (mode) => {
      const r = replica(mode);
      r.callsEqual(structEq);
      r.arm('document-watcher', () => {
        r.write({ a: 2 });
        r.write({ a: 1 });
      });
      const threw = thrownBy(() => r.receive(envelope(1, { a: 1 }, { p: 50 })));
      return { r, threw };
    },
    promises: {
      'the receive is taken': ({ r, threw }) => {
        expect(threw).toBeUndefined();
        expect(r.sync.watermark()).toEqual({ q: 1 });
        settledAs(r, { ...START(), a: 1 });
      },
      'the value of the peer is not sent as an own write': ({ r }) => {
        r.sync.flush();
        expectTold(r, []);
      },
    },
    rests: true,
  });

  scenario({
    name: 'by value: a getter of an envelope writes, and writes the old value back',
    modes: BOTH,
    run: (mode) => {
      const r = replica(mode);
      r.callsEqual(structEq);
      r.arm('getter', () => {
        r.write({ b: 2 });
        r.write({ b: 0 });
      });
      const env = readingAsks(r, envelope(1, { b: 9 }, { p: 50 }), 'origin');
      let inner: unknown;
      const threw = thrownBy(() =>
        r.sync.override(() => {
          r.write({ a: 1 });
          inner = thrownBy(() => r.sync.receive(env));
        }),
      );
      return { r, threw, inner };
    },
    promises: {
      'the receive raises, and the scope goes on': ({ threw, inner }) => {
        expectOwnError(inner);
        expect(threw).toBeUndefined();
      },
      'the write of the body goes out with its bump': ({ r }) => {
        settledAs(r, { ...START(), a: 1 });
        expectTold(r, [[1, { a: 1 }]]);
        expect(epochs(r)).toEqual([1]);
      },
    },
    rests: true,
  });

  scenario({
    name: 'a receive is refused by the document, and the read after it raises',
    modes: BOTH,
    run: (mode) => {
      const r = replica(mode);
      const env = envelope(1, { a: 50 }, { p: 50 });
      r.arm('equal', () => {
        r.refuseSets(1);
        r.failReads(1);
      });
      const threw = thrownBy(() => r.receive(env));
      return { r, env, threw };
    },
    promises: {
      'the call raises, and the envelope was not taken': ({ r, threw }) => {
        expect(threw).toBeInstanceOf(ArmedRaise);
        expect(r.sync.watermark()).toEqual({});
        settledAs(r, START());
      },
      'the older value is not sent': ({ r }) => {
        r.sync.flush();
        expectTold(r, []);
      },
      'the same envelope is taken when it comes again': ({ r, env }) => {
        r.receive(env);
        settledAs(r, { ...START(), a: 50 });
      },
    },
    rests: true,
  });

  scenario({
    name: 'a receive sets the document, a watcher raises, and the read after it raises',
    modes: BOTH,
    run: (mode) => {
      const r = replica(mode);
      const env = envelope(1, { a: 50 }, { p: 50 });
      r.arm('document-watcher', () => {
        r.failReads(1);
        throw new ArmedRaise('the watcher raised');
      });
      const threw = thrownBy(() => r.receive(env));
      return { r, env, threw };
    },
    promises: {
      'the call throws what the watcher did, and the envelope was not taken': ({
        r,
        threw,
      }) => {
        expect((threw as Error).message).toBe('the watcher raised');
        expect(r.sync.watermark()).toEqual({});
        settledAs(r, START());
      },
      'the value of the peer is not sent as an own write': ({ r }) => {
        r.sync.flush();
        expectTold(r, []);
      },
      'the same envelope is taken when it comes again': ({ r, env }) => {
        r.receive(env);
        settledAs(r, { ...START(), a: 50 });
      },
    },
    rests: true,
  });

  const TEN = envelope(1, { a: 10 }, { p: 50 });
  const TEN_AGAIN = envelope(2, { a: 10 }, { p: 60, epoch: 1 });
  const TEN_CALLS: readonly (readonly [
    string,
    (r: Replica) => void,
    number,
  ])[] = [
    ['a peer writes that value', (r) => r.receive(TEN_AGAIN), 0],
    ['an emission writes that value', (r) => r.emit({ a: 10 }), 1],
    [
      'a commit writes that value',
      (r) => {
        r.sync.commitScope(r.sync.captureFrontier(), () => r.write({ a: 10 }));
      },
      0,
    ],
  ];
  for (const [what, call, sends] of TEN_CALLS)
    scenario({
      name: `a set back to the value a peer wrote is refused once, and then ${what}`,
      modes: BOTH,
      run: (mode) => {
        const r = replica(mode);
        r.receive(TEN);
        fails(r, { a: 20 }, () => r.refuseSets(1));
        call(r);
        return { r };
      },
      promises: {
        'it is shown, here as at a peer': ({ r }) => {
          settledAs(r, { ...START(), a: 10 });
          expectTold(r, sends ? [[1, { a: 10 }]] : []);
        },
      },
      rests: true,
    });
  scenario({
    name: 'a set back to the value a peer wrote is refused each time, and then the peer writes that value again',
    modes: BOTH,
    run: (mode) => {
      const r = replica(mode);
      r.receive(TEN);
      failsAndKeeps(r, { a: 20 }, 'a', 20, 10);
      r.receive(TEN_AGAIN);
      return { r };
    },
    promises: {
      'the envelope is taken, and `settled` says that another value is shown':
        ({ r }) => {
          expect(r.sync.watermark()).toEqual({ q: 2 });
          expect(r.shown()).toEqual({ ...START(), a: 20 });
          expect(r.sync.settled()).toBe(false);
        },
      'an emission and a commit of that value raise, and send nothing': ({
        r,
      }) => {
        for (const [, call] of TEN_CALLS.slice(1)) {
          const threw = thrownBy(() => call(r));
          expectOwnError(threw);
          expect((threw as Error).message).toContain('could not take back');
        }
        expectTold(r, []);
      },
      'once the document lets go, the next call shows it': ({ r }) => {
        letsGo(r);
        settledAs(r, { ...START(), a: 10 });
        expectTold(r, []);
      },
    },
  });

  scenario({
    name: 'a subscriber opens a scope as an outer one begins, its set back is refused, and it catches the raise',
    modes: BOTH,
    run: (mode) => {
      const r = replica(mode);
      const bodies: string[] = [];
      r.arm('first-subscriber', () => {
        fails(r, { a: 1 }, () => r.refuseSets(1));
        r.write({ b: 2 });
      });
      r.write({ c: 3 });
      const threw = thrownBy(() =>
        r.sync.override(() => {
          bodies.push('outer');
        }),
      );
      return { r, bodies, threw };
    },
    promises: {
      'the outer body runs, and the call does not raise': ({
        bodies,
        threw,
      }) => {
        expect(threw).toBeUndefined();
        expect(bodies).toEqual(['outer']);
      },
      'what was written before and by the subscriber is told, and no more': ({
        r,
      }) => {
        expectTold(r, [
          [1, { c: 3 }],
          [2, { b: 2 }],
        ]);
        expect(r.sync.behind()).toBe(false);
        settledAs(r, { ...START(), b: 2, c: 3 });
      },
    },
    rests: true,
  });

  for (const [what, begins] of [
    ['in the body', false],
    ['by a subscriber as the scope begins', true],
  ] as const)
    scenario({
      name: `a replica is destroyed ${what}, and the next read of the document raises`,
      modes: BOTH,
      unarmed: true,
      run: (mode) => {
        const r = replica(mode);
        let sets = -1;
        const destroy = (): void => {
          r.sync.destroy();
          sets = r.sets();
        };
        if (begins) {
          r.arm('first-subscriber', destroy);
          r.write({ c: 3 });
        }
        const threw = thrownBy(() =>
          r.sync.override(() => {
            r.write({ a: 1 });
            if (!begins) destroy();
            r.failReads(1);
          }),
        );
        return { r, threw, sets };
      },
      promises: {
        'the call does not raise': ({ threw }) => expect(threw).toBeUndefined(),
        'the document is not set any more, and keeps what the body wrote': ({
          r,
          sets,
        }) => {
          expect(r.sets()).toBe(sets);
          expect(r.shown()).toEqual({
            ...START(),
            a: 1,
            ...(begins ? { c: 3 } : {}),
          });
          expect(r.sync.settled()).toBe(true);
        },
      },
    });

  scenario({
    name: 'the clock raises in a flush of a body, and the read after it raises once',
    modes: BOTH,
    run: (mode) => {
      const r = replica(mode);
      let inner: unknown;
      const error = new ArmedRaise('the clock raised');
      const threw = thrownBy(() =>
        r.sync.override(() => {
          r.write({ a: 1 });
          r.arm('next', () => {
            r.failReads(1);
            throw error;
          });
          inner = thrownBy(() => r.sync.flush());
          r.write({ b: 2 });
        }),
      );
      return { r, threw, inner, error };
    },
    promises: {
      'the flush raises, and the scope goes on': ({ threw, inner, error }) => {
        expect(inner).toBe(error);
        expect(threw).toBeUndefined();
      },
      'both writes of the body go out with its bump': ({ r }) => {
        settledAs(r, { ...START(), a: 1, b: 2 });
        expectTold(r, [[1, { a: 1, b: 2 }]]);
        expect(epochs(r)).toEqual([1, 1]);
      },
    },
    rests: true,
  });

  scenario({
    name: 'arrays by index: an item is left shown at the end of an array, and the app adds one after it',
    modes: BOTH,
    run: (mode) => {
      const start: Doc = { l: [7] };
      const r = replica(mode, { start, arrays: 'index' });
      failsAndKeeps(r, { l: [7, 'B'] }, 'l', [7, 'B'], [7]);
      const left = !r.sync.settled();
      r.write({ l: [7, 'B', 'C'] });
      r.sync.flush();
      return { r, start, left };
    },
    promises: {
      'the array goes out whole, with the item that was left shown': ({
        r,
        left,
      }) => {
        expect(left).toBe(true);
        expectTold(r, [[1, { l: [7, 'B', 'C'] }]]);
      },
      'every replica shows it, and nothing is owed': ({ r, start }) => {
        settledAs(r, { l: [7, 'B', 'C'] });
        expect(peerWith(r.heard[0], start).shown()).toEqual(r.shown());
      },
    },
  });

  const hasX = (value: unknown): boolean =>
    typeof value === 'object' && value !== null && 'x' in value;
  const belowTheRecord = (
    mode: Mode,
    keeps: (shown: unknown, next: unknown) => boolean,
  ): { readonly r: Replica; readonly left: boolean } => {
    const r = replica(mode);
    r.receive(TEN);
    fails(r, { a: { x: 1 } }, () =>
      r.callsEqual((shown, next) => keeps(shown['a'], next['a'])),
    );
    const left = !r.sync.settled();
    r.write({ a: { x: 1, y: 2 } });
    r.sync.flush();
    return { r, left };
  };
  scenario({
    name: 'a record is left shown over the plain value of a peer, and the app writes below it',
    modes: BOTH,
    run: (mode) =>
      belowTheRecord(
        mode,
        (shown, next) => structEq(shown, { x: 1 }) && next === 10,
      ),
    promises: {
      'that write alone goes out, as the record it makes, and is shown everywhere':
        ({ r, left }) => {
          expect(left).toBe(true);
          settledAs(r, { ...START(), a: { y: 2 } });
          expectTold(r, [[1, { a: { y: 2 } }]]);
        },
    },
    rests: true,
  });
  scenario({
    name: 'the same, and the document keeps the record also after that write',
    modes: BOTH,
    run: (mode) =>
      belowTheRecord(mode, (shown, next) => hasX(shown) && !hasX(next)),
    promises: {
      'the write goes out below it': ({ r }) => {
        expect(r.shown()).toEqual({ ...START(), a: { x: 1, y: 2 } });
        expect(r.sync.settled()).toBe(false);
        expectTold(r, [[1, { 'a.y': 2 }]]);
      },
      'no peer shows it, and once the document lets go it is not shown here either':
        ({ r }) => {
          letsGo(r);
          settledAs(r, { ...START(), a: 10 });
        },
      'one clean flush later it is at rest': ({ r }) => {
        letsGo(r);
        expectAtRest(r);
      },
    },
  });

  for (const [what, call, brings] of [
    ['a flush', (r) => r.sync.flush(), {}],
    ['a receive', (r) => r.receive(envelope(1, { b: 5 }, { p: 10 })), { b: 5 }],
    ['a captured frontier', (r) => r.sync.captureFrontier(), {}],
    ['a checkpoint', (r) => r.sync.snapshot(), {}],
    [
      'a hydrate',
      (r) => r.sync.hydrate(checkpoint(envelope(1, { b: 5 }, { p: 10 }))),
      { b: 5 },
    ],
    ['a restore', (r) => r.sync.restore([earlier(1, { b: 5 })], 1), { b: 5 }],
  ] as readonly (readonly [string, (r: Replica) => void, Doc])[])
    scenario({
      name: `${what}, whose first read of the document raises and the next ones work again`,
      modes: BOTH,
      run: (mode) => {
        const r = replica(mode);
        failsUnread(r, { a: 1 }, false);
        r.failReads(1);
        return { r, threw: thrownBy(() => call(r)) };
      },
      promises: {
        'the call works, and what an earlier one could not take back is not sent':
          ({ r, threw }) => {
            expect(threw).toBeUndefined();
            r.sync.flush();
            expectTold(r, []);
            settledAs(r, { ...START(), ...brings });
          },
      },
    });

  const other = envelope(1, { c: 9 }, { p: 90, origin: 'z' });
  scenario({
    name: 'a value of the app calls the replica as it is compared with what the document may show',
    modes: BOTH,
    run: (mode) => {
      const r = replica(mode, { start: { ...START(), b: { x: 0 } } });
      failsUnread(r, { a: 1 }, false);
      const raised: unknown[] = [];
      let isAsking = false;
      const b = Object.defineProperty({}, 'x', {
        enumerable: true,
        get: () => {
          if (isAsking) return 1;
          isAsking = true;
          raised.push(thrownBy(() => r.sync.receive(other)));
          isAsking = false;
          return 1;
        },
      });
      r.write({ b });
      r.readsAgain();
      r.sync.flush();
      return { r, raised };
    },
    promises: {
      'each such call raises, and takes nothing': ({ r, raised }) => {
        expect(raised.length).toBeGreaterThan(0);
        for (const error of raised)
          expect((error as Error).message).toContain('receive was called by');
        expect(r.sync.watermark()['z']).toBeUndefined();
      },
    },
  });

  scenario({
    name: 'a receive of a body is refused, the read after it raises, and the body opens a scope',
    modes: BOTH,
    run: (mode) => {
      const r = replica(mode);
      let inner: unknown;
      const threw = thrownBy(() =>
        r.sync.override(() => {
          r.arm('equal', () => {
            r.refuseSets(1);
            r.failReads(1);
          });
          inner = thrownBy(() => r.receive(envelope(1, { a: 50 }, { p: 50 })));
          r.sync.override(() => r.write({ b: 2 }));
        }),
      );
      return { r, threw, inner };
    },
    promises: {
      'the receive raises, and both scopes go on': ({ r, threw, inner }) => {
        expect(inner).toBeInstanceOf(ArmedRaise);
        expect(threw).toBeUndefined();
        settledAs(r, { ...START(), b: 2 });
        expectTold(r, [[1, { b: 2 }]]);
      },
    },
    rests: true,
  });

  scenario({
    name: 'the same receive is made by a subscriber as a body tells, and it catches the raise',
    modes: BOTH,
    run: (mode) => {
      const r = replica(mode);
      let inner: unknown;
      r.arm('first-subscriber', () => {
        r.arm('equal', () => {
          r.refuseSets(1);
          r.failReads(1);
        });
        inner = thrownBy(() => r.receive(envelope(1, { a: 50 }, { p: 50 })));
      });
      const threw = thrownBy(() =>
        r.sync.override(() => {
          r.write({ b: 1 });
          r.sync.flush();
          r.write({ b: 2 });
        }),
      );
      return { r, threw, inner };
    },
    promises: {
      'the receive raises, and the scope of the body goes on': ({
        r,
        threw,
        inner,
      }) => {
        expect(inner).toBeInstanceOf(ArmedRaise);
        expect(threw).toBeUndefined();
        settledAs(r, { ...START(), b: 2 });
        expectTold(r, [
          [1, { b: 1 }],
          [2, { b: 2 }],
        ]);
      },
    },
    rests: true,
  });

  for (let times = 1; times <= 12; times++)
    scenario({
      name: `a watcher writes and raises as a subscriber receives while a body tells, and the next ${times} reads raise`,
      run: (mode) => {
        const r = replica(mode);
        const env = envelope(1, { b: 50 }, { p: 50 });
        let inner: unknown;
        r.arm('first-subscriber', () => {
          r.arm('document-watcher', () => {
            r.write({ d: 4 });
            r.failReads(times);
            throw new ArmedRaise('the watcher raised');
          });
          inner = thrownBy(() => r.receive(env));
        });
        thrownBy(() =>
          r.sync.override(() => {
            r.write({ a: 1 });
            r.sync.flush();
          }),
        );
        r.readsAgain();
        r.sync.flush();
        return { r, inner };
      },
      promises: {
        'the receive raises, and its value is not sent as an own write': ({
          r,
          inner,
        }) => {
          expect(inner).toBeInstanceOf(ArmedRaise);
          expect(r.sync.watermark()['q']).toBeUndefined();
          for (const [, values] of told(r, 0))
            expect(values).not.toHaveProperty('b');
          expect(r.shown()['b']).toBe(0);
        },
      },
      rests: true,
    });

  scenario({
    name: 'a subscriber writes as a body tells, and as that is told opens a scope whose set back is refused, and catches the raise',
    modes: BOTH,
    run: (mode) => {
      const r = replica(mode);
      let caught: unknown;
      r.arm('first-subscriber', () => {
        r.write({ b: 2 });
        r.arm('first-subscriber', () => {
          caught = new ArmedRaise('the clock raised');
          r.arm('next', () => {
            r.refuseSets(1);
            throw caught;
          });
          thrownBy(() => r.sync.override(() => r.write({ c: 3 })));
        });
      });
      let inner: unknown;
      const threw = thrownBy(() =>
        r.sync.override(() => {
          r.write({ a: 1 });
          inner = thrownBy(() => r.sync.flush());
        }),
      );
      return { r, threw, inner, caught };
    },
    promises: {
      'the flush of the body raises, and so does its scope': ({
        threw,
        inner,
        caught,
      }) => {
        expect(caught).toBeDefined();
        expect(inner).toBe(caught);
        expect(threw).toBe(caught);
      },
      'what was told before stays, and nothing of the inner scope is sent': ({
        r,
      }) => {
        settledAs(r, { ...START(), a: 1, b: 2 });
        r.sync.flush();
        expectTold(r, [
          [1, { a: 1 }],
          [2, { b: 2 }],
        ]);
      },
    },
    rests: true,
  });

  scenario({
    name: 'the comparator writes and raises in a receive of a body, and a watcher of `behind` writes as that is left shown',
    modes: BOTH,
    run: (mode) => {
      const r = replica(mode);
      const error = new ArmedRaise('the comparator raised');
      let inner: unknown;
      const threw = thrownBy(() =>
        r.sync.override(() => {
          r.arm('equal', () => {
            r.write({ d: 4 });
            r.arm('behind-watcher', () => r.write({ e: 5 }));
            throw error;
          });
          inner = thrownBy(() => r.receive(envelope(1, { a: 50 }, { p: 50 })));
          r.write({ b: 2 });
        }),
      );
      return { r, threw, inner, error };
    },
    promises: {
      'the receive raises and stops the scope': ({ threw, inner, error }) => {
        expect(inner).toBe(error);
        expect(threw).toBe(error);
      },
      'nothing is sent, and the document is set right as the call ends': ({
        r,
      }) => {
        settledAs(r, START());
        r.sync.flush();
        expectTold(r, []);
      },
    },
    rests: true,
  });

  scenario({
    name: 'the clock writes in a scope opened in a body, its set back is refused, and the document cannot be read just as that scope stops',
    modes: BOTH,
    run: (mode) => {
      const r = replica(mode);
      let inner: unknown;
      let within: Doc = {};
      const threw = thrownBy(() =>
        r.sync.override(() => {
          inner = thrownBy(() =>
            r.sync.override(() => {
              r.write({ a: 1 });
              r.arm('next', () => {
                r.write({ d: 4 });
                r.refuseSets(1);
                // it runs as what is left is noted: the rest of the set back, and then the stop
                r.arm('behind-watcher', () => r.failReads(6));
              });
              thrownBy(() => r.sync.flush());
            }),
          );
          within = r.shown();
          r.write({ b: 2 });
        }),
      );
      return { r, threw, inner, within };
    },
    promises: {
      'the inner scope raises, and as it ends the document shows what it did before':
        ({ inner, within }) => {
          expectOwnError(inner);
          expect(within).toEqual(START());
        },
      'the outer scope stops with it, and nothing is sent': ({
        r,
        threw,
        inner,
      }) => {
        expect(threw).toBe(inner);
        settledAs(r, START());
        expectTold(r, []);
      },
    },
    rests: true,
  });

  scenario({
    name: 'a getter of an envelope writes in a receive of a body, and the next five reads raise',
    modes: BOTH,
    run: (mode) => {
      const r = replica(mode);
      r.arm('getter', () => {
        r.write({ c: 4 });
        r.arm('equal', () => r.failReads(5));
      });
      const env = readingAsks(r, envelope(1, { a: 9 }, { p: 50 }), 'origin');
      let inner: unknown;
      const threw = thrownBy(() =>
        r.sync.override(() => {
          r.write({ b: 2 });
          inner = thrownBy(() => r.sync.receive(env));
        }),
      );
      r.readsAgain();
      return { r, threw, inner };
    },
    promises: {
      'the receive raises, and so does the scope': ({ threw, inner }) => {
        expectOwnError(inner);
        expect(threw).toBe(inner);
      },
      'the write of the body does not go out after its scope raised': ({
        r,
      }) => {
        r.sync.flush();
        expectTold(r, []);
        settledAs(r, START());
      },
    },
    rests: true,
  });

  for (const [what, start, writes, over, arrays] of [
    ['the same value', START(), { c: 3 }, { c: 33 }, 'unit'],
    [
      'another item of its array',
      { ...START(), l: [7] },
      { l: [7, 'S'] },
      { l: ['B', 'S'] },
      'unit',
    ],
    [
      'another item of its array, arrays by index,',
      { ...START(), l: [7] },
      { l: [7, 'S'] },
      { l: ['B', 'S'] },
      'index',
    ],
    [
      'another value of its record',
      START(),
      { n: { x: 1 } },
      { n: { x: 1, y: 2 } },
      'unit',
    ],
  ] as readonly (readonly [string, Doc, Doc, Doc, 'unit' | 'index'])[])
    scenario({
      name: `a write of a subscriber waits as the scope stops, the body writes ${what} over it, and the set back is refused`,
      modes: BOTH,
      run: (mode) => {
        const r = replica(mode, { start, arrays });
        r.arm('first-subscriber', () => {
          r.write(writes);
          r.raiseAt('next');
        });
        const threw = thrownBy(() =>
          r.sync.override(() => {
            r.write({ a: 1 });
            thrownBy(() => r.sync.flush());
            r.write(over);
            r.refuseSets(1);
          }),
        );
        return { r, threw };
      },
      promises: {
        'the call throws what stopped the scope': ({ r, threw }) => {
          expect(r.raises).toHaveLength(1);
          expect(threw).toBe(r.raises[0]);
        },
        'the write that waited is shown and goes out plain, without that of the body':
          ({ r }) => {
            r.sync.flush();
            settledAs(r, { ...start, a: 1, ...writes });
            expect(r.heard[0]).toHaveLength(2);
            expect(
              epochs(r)
                .slice(1)
                .every((epoch) => epoch === 0),
            ).toBe(true);
            expect(peerWith(r.heard[0], start).shown()).toEqual(r.shown());
          },
      },
    });

  scenario({
    name: 'a receive of a body is refused, the read after it and the third one raise, and the body writes the value it brought',
    modes: BOTH,
    run: (mode) => {
      const r = replica(mode);
      let inner: unknown;
      const threw = thrownBy(() =>
        r.sync.override(() => {
          r.arm('equal', () => {
            r.refuseSets(1);
            r.failReads(1, 1, 1);
          });
          inner = thrownBy(() => r.receive(envelope(1, { a: 50 }, { p: 50 })));
          r.write({ a: 50 });
        }),
      );
      r.readsAgain();
      return { r, threw, inner };
    },
    promises: {
      'the receive raises, and so does the scope: its write is not dropped without a word':
        ({ threw, inner }) => {
          expect(inner).toBeInstanceOf(ArmedRaise);
          expect(threw).toBe(inner);
        },
      'the write of the body is taken back, and not sent': ({ r }) => {
        r.sync.flush();
        settledAs(r, START());
        expectTold(r, []);
      },
    },
    rests: true,
  });

  describe('the warning of a write that is taken back', () => {
    const warned = (isDev: boolean, run: () => void): string[] => {
      const g = globalThis as { ngDevMode?: unknown };
      const had = Object.hasOwn(g, 'ngDevMode');
      const prev = g.ngDevMode;
      const warn = vi.spyOn(console, 'warn').mockReturnValue(undefined);
      try {
        if (!isDev) g.ngDevMode = false;
        run();
        return warn.mock.calls.map(([text]) => String(text));
      } finally {
        warn.mockRestore();
        if (had) g.ngDevMode = prev;
        else delete g.ngDevMode;
      }
    };
    /** Nothing can be read from before the set back on, and then the app writes. */
    const writesUnread = (r: Replica, values: Doc): void => {
      fails(r, { a: 1 }, () => {
        r.refuseSets(1);
        r.failReads(Infinity);
      });
      expect(r.sync.settled()).toBe(false);
      r.write(values);
      r.readsAgain();
    };

    it('in dev mode it comes once, and names what goes back', () => {
      const r = replica('driver');
      const texts = warned(true, () => {
        writesUnread(r, { b: 2 });
        r.sync.flush();
        r.sync.flush();
        r.receive(envelope(1, { c: 1 }, { p: 10 }));
      });
      expect(texts).toHaveLength(1);
      expect(texts[0]).toContain('["a"], ["b"]:');
      settledAs(r, { ...START(), c: 1 });
      expectTold(r, []);
    });

    it('it names five places at most', () => {
      const r = replica('driver');
      const texts = warned(true, () => {
        writesUnread(r, { b: 2, c: 3, d: 4, e: 5, f: 6, g: 7 });
        r.sync.flush();
      });
      expect(texts).toHaveLength(1);
      expect(texts[0]).toContain('["a"], ["b"], ["c"], ["d"], ["e"], 2 more:');
    });

    it('out of dev mode it does not come, and the write is taken back all the same', () => {
      const r = replica('driver');
      const texts = warned(false, () => {
        writesUnread(r, { b: 2 });
        r.sync.flush();
      });
      expect(texts).toEqual([]);
      settledAs(r, START());
      expectTold(r, []);
    });

    it('an app that waits until `settled` is true, and then writes, loses nothing', () => {
      const r = replica('driver');
      const texts = warned(true, () => {
        writesUnread(r, {});
        r.sync.flush();
        expect(r.sync.settled()).toBe(true);
        r.write({ b: 2 });
        r.sync.flush();
      });
      // that of the call that raised went back
      expect(texts).toHaveLength(1);
      expect(texts[0]).toContain('at ["a"]:');
      settledAs(r, { ...START(), b: 2 });
      expectTold(r, [[1, { b: 2 }]]);
    });

    for (const [what, run] of [
      [
        'ordinary writes, a receive, scopes, an emission, a restore, a hydrate and a seed',
        (r) => {
          r.sync.restore([earlier(1, { a: 9 })], 1);
          r.write({ b: 1 });
          r.sync.flush();
          r.receive(envelope(1, { c: 1 }, { p: 10 }));
          r.sync.override(() => r.write({ b: 2 }));
          r.sync.commitScope(r.sync.captureFrontier(), () => r.write({ b: 3 }));
          r.emit({ b: 4 });
          r.sync.hydrate(r.sync.snapshot());
          r.sync.seed();
        },
      ],
      [
        'a call that raises, and its set back holds',
        (r) => {
          fails(r, { a: 1 }, () => undefined);
          r.write({ b: 2 });
          r.sync.flush();
        },
      ],
      [
        'a set back that is refused each time, and the app writes meanwhile',
        (r) => {
          failsAndKeeps(r, { a: 1 }, 'a', 1, 0);
          r.write({ b: 2 });
          r.sync.flush();
          letsGo(r);
        },
      ],
      [
        'a document that was read before its set back and not after, and the app writes meanwhile',
        (r) => {
          failsUnread(r, { a: 1 }, false);
          r.write({ b: 2 });
          r.readsAgain();
          r.sync.flush();
          settledAs(r, { ...START(), b: 2 });
          expectTold(r, [[1, { b: 2 }]]);
        },
      ],
    ] as readonly (readonly [string, (r: Replica) => void])[])
      it(`it does not come for ${what}`, () => {
        const r = replica('driver');
        expect(warned(true, () => run(r))).toEqual([]);
        expect(r.sync.settled()).toBe(true);
      });
  });
});

it('every line of `RED` names a promise of a scenario', () => {
  expect([...RED].filter((name) => !named.has(name))).toEqual([]);
});
