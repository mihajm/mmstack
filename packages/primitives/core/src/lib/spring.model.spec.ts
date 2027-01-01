import {
  createEnvironmentInjector,
  EnvironmentInjector,
  signal,
} from '@angular/core';
import { TestBed } from '@angular/core/testing';
import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFrameClock } from './frame-clock';
import { spring, type SpringSignal } from './spring';
import {
  applies,
  born,
  moves,
  read,
  type SpringAct,
  type SpringEvent,
  type SpringReading,
  type SpringSegment,
  type SpringState,
  step,
} from './spring-segment';

// Does a spring do what its equation says, whatever it is given and whenever it is read?
//
// First part: random lives of the pure model, over the whole range of numbers it takes. Two judges
// stand beside it. The equation is solved again by the exponential of its matrix in whole numbers of
// 512 binary digits, a way that knows no damping regimes and loses nothing. And a plain record of
// what was given says what each event must answer and where each move must begin.
//
// Second part: `spring()` itself, a few of them on one clock whose frames and time are set by hand,
// some following others, against the pure model fed with the instants the rules give.
//
// All seeds are fixed. No failure in a bounded search is evidence, not a proof.
//
// NON-COVERAGE:
// - a state that has grown past 1e18, and moves read more than 1e30 s after they began
// - the order in which springs on one clock are called in a frame, beyond what a follower shows
// - a real frame source, a component's view, the server

vi.setConfig({ testTimeout: 60_000 });

const FLOOR = 1e-12;
const LATEST = 1e-6;
/** What a reading may be off by, as a part of the move's scale. */
const CLOSE = 1e-12;
const REST_BOX = { restSpeed: 0.01, restDelta: 0.01 };

const isPlace = (n: number) => Math.abs(n) <= 1e12;
const isStrength = (n: number) => n >= 1e-12 && n <= 1e12;

/** The next double after a positive one. */
function nextUp(n: number): number {
  const bits = new DataView(new ArrayBuffer(8));
  bits.setFloat64(0, n);
  bits.setBigInt64(0, bits.getBigInt64(0) + 1n);
  return bits.getFloat64(0);
}
function nextDown(n: number): number {
  const bits = new DataView(new ArrayBuffer(8));
  bits.setFloat64(0, n);
  bits.setBigInt64(0, bits.getBigInt64(0) - 1n);
  return bits.getFloat64(0);
}
const spacing = (n: number) => nextUp(Math.abs(n)) - Math.abs(n);

type Quad = readonly [bigint, bigint, bigint, bigint];

const DIGITS = 512n;
const UNIT = 2 ** 512;
const fixed = (n: number) => BigInt(Math.trunc(n * UNIT));
const cut = (n: bigint) => n >> DIGITS;
const product = (a: Quad, b: Quad): Quad => [
  cut(a[0] * b[0] + a[1] * b[2]),
  cut(a[0] * b[1] + a[1] * b[3]),
  cut(a[2] * b[0] + a[3] * b[2]),
  cut(a[2] * b[1] + a[3] * b[3]),
];

/** The distance to the target and the velocity the equation gives, `elapsed` seconds into a move. */
function solved(segment: SpringSegment, elapsed: number) {
  const { x0, v0, target, stiffness, damping } = segment;
  if (elapsed > 1e30) return { d: 0, v: 0 };

  const size = (1 + stiffness + damping) * elapsed;
  const halvings = Math.max(0, Math.ceil(Math.log2(size)) + 16);
  const small = (n: number) =>
    cut(fixed(n) * fixed(elapsed)) >> BigInt(halvings);
  const matrix: Quad = [0n, small(1), -small(stiffness), -small(damping)];

  let sum: Quad = [1n << DIGITS, 0n, 0n, 1n << DIGITS];
  let term = sum;
  for (let i = 1n; term.some((n) => n > 1n || n < -1n); i++) {
    const [a, b, c, d] = product(term, matrix);
    term = [a / i, b / i, c / i, d / i];
    sum = [
      sum[0] + term[0],
      sum[1] + term[1],
      sum[2] + term[2],
      sum[3] + term[3],
    ];
  }
  for (let i = 0; i < halvings; i++) sum = product(sum, sum);

  const d0 = fixed(x0) - fixed(target);
  const speed = fixed(v0);
  return {
    d: Number(cut(sum[0] * d0 + sum[1] * speed)) / UNIT,
    v: Number(cut(sum[2] * d0 + sum[3] * speed)) / UNIT,
  };
}

const amplitude = ({ x0, v0, target, stiffness }: SpringSegment) =>
  Math.hypot(x0 - target, v0 / Math.sqrt(stiffness));

function expectNear(got: number, want: number, scale: number, what: string) {
  if (!(Math.abs(got - want) <= CLOSE * scale))
    throw new Error(`${what}: ${got}, wanted ${want}, scale ${scale}`);
}

/** One reading of a stored state, judged on its own. */
function judge(state: SpringState, t: number): SpringReading {
  const { segment, restSpeed, restDelta } = state;
  const got = read(state, t);
  const at = `at ${t} in ${JSON.stringify(segment)}`;
  const moving =
    segment.mode === 'moving' && t - segment.t0 < state.restElapsed;
  expect(got.frame, at).toBe(moving);
  expect(moves(state, t), at).toBe(moving);
  if (segment.mode !== 'moving') {
    const { mode, x0 } = segment;
    const still = { value: x0, velocity: 0, mode, frame: false };
    expect(got, at).toEqual({ ...still, atRest: mode === 'rest' });
    return got;
  }

  const { x0, target, stiffness } = segment;
  const { d, v } = solved(segment, t - segment.t0);
  const root = Math.sqrt(stiffness);
  const size = amplitude(segment);

  if (got.mode === 'rest') {
    const still = { value: target, velocity: 0, atRest: true };
    expect(got, at).toEqual({ ...still, mode: 'rest', frame: false });
    if (Math.abs(d) > Math.max(restDelta, FLOOR * size))
      throw new Error(`at rest ${d} from its target, ${at}`);
    if (Math.abs(v) > Math.max(restSpeed, FLOOR * root * size))
      throw new Error(`at rest with speed ${v}, ${at}`);
    return got;
  }

  expect(got, at).toMatchObject({ mode: 'moving', atRest: false, frame: true });
  const scale = 1 + Math.abs(target) + Math.abs(x0) + size;
  expectNear(got.value, target + d, scale, `value ${at}`);
  expectNear(got.velocity, v, 1 + root * size, `velocity ${at}`);
  const edge = Math.min(restSpeed ** 2, stiffness * restDelta ** 2);
  if (v * v + stiffness * d * d < LATEST * edge)
    throw new Error(`still moving, ${d} from its target, ${at}`);
  return got;
}

function freeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    Object.values(value).forEach(freeze);
  }
  return value;
}

/** Numbers for a spring: as given, or by a ratio to critical damping. */
type Drawn = { readonly stiffness: number; readonly damping: number };

type Move =
  | { readonly kind: 'tick' }
  | { readonly kind: 'target'; readonly y: number | 'same' | 'here' }
  | { readonly kind: 'hold'; readonly x: number | 'here' }
  | { readonly kind: 'release'; readonly v: number | 'cancel' }
  | { readonly kind: 'params'; readonly to: Drawn | 'same' | 'first' };

/** How long after the last event: a part of the move in flight, seconds, or doubles. */
type Wait =
  | { readonly part: number }
  | { readonly seconds: number }
  | { readonly doubles: number };

interface Life {
  readonly made: Drawn & {
    readonly x: number;
    readonly t: number;
    readonly restSpeed: number;
    readonly restDelta: number;
  };
  readonly moves: readonly (readonly [Wait, Move])[];
}

const pick = fc.constantFrom;
const anywhere = (low: number, high: number) =>
  fc.double({ min: low, max: high, noNaN: true });
/** A size drawn by its exponent, so every size is as likely as another. */
const sized = (low: number, high: number) =>
  anywhere(low, high).map((e) => 10 ** e);

const goodPlace = fc.oneof(
  { weight: 3, arbitrary: pick(0, 0, 10, -5, 240) },
  { weight: 3, arbitrary: anywhere(-500, 500) },
  {
    weight: 1,
    arbitrary: fc.tuple(pick(1, -1), sized(-12, 12)).map(([s, n]) => s * n),
  },
  { weight: 1, arbitrary: pick(1e12, -1e12) },
);
const badPlace = pick(NaN, Infinity, -Infinity, nextUp(1e12), -nextUp(1e12));
const badStrength = pick(0, -1, NaN, Infinity, nextUp(1e12), nextDown(1e-12));

const critical = (stiffness: number, off: number): Drawn => ({
  stiffness,
  damping: Math.min(1e12, 2 * Math.sqrt(stiffness) * (1 + off)),
});
const nearCritical = fc
  .tuple(
    fc.oneof(pick(100, 25, 400), sized(-6, 6)),
    fc.oneof(
      pick(0),
      fc.tuple(pick(1, -1), sized(-12, -4)).map(([s, n]) => s * n),
      anywhere(1e-7, 4e-7),
    ),
  )
  .map(([stiffness, off]) => critical(stiffness, off));
const goodNumbers: fc.Arbitrary<Drawn> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      stiffness: pick(100, 170, 400, 9),
      damping: pick(1, 4, 20, 26, 90),
    }),
  },
  { weight: 3, arbitrary: nearCritical },
  {
    weight: 2,
    arbitrary: fc.record({
      stiffness: sized(-12, 12),
      damping: sized(-12, 12),
    }),
  },
);
const badNumbers = fc
  .tuple(goodNumbers, badStrength, fc.boolean())
  .map(([n, bad, first]) =>
    first ? { ...n, stiffness: bad } : { ...n, damping: bad },
  );
const mostly = <T>(good: fc.Arbitrary<T>, bad: fc.Arbitrary<T>, weight = 9) =>
  fc.oneof({ weight, arbitrary: good }, { weight: 1, arbitrary: bad });

const threshold = mostly(
  fc.oneof(pick(0.01, 0.01, 1e-12), sized(-12, 1)),
  fc.oneof(badStrength, pick(1.2e12)),
);

const move: fc.Arbitrary<Move> = fc.oneof(
  { weight: 1, arbitrary: fc.record({ kind: pick('tick' as const) }) },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: pick('target' as const),
      y: mostly(
        fc.oneof(
          { weight: 4, arbitrary: goodPlace },
          { weight: 1, arbitrary: pick('same' as const, 'here' as const) },
        ),
        badPlace,
      ),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: pick('hold' as const),
      x: mostly(fc.oneof(goodPlace, pick('here' as const)), badPlace),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: pick('release' as const),
      v: mostly(
        fc.oneof(goodPlace, pick(0, 0.005, 300, 'cancel' as const)),
        badPlace,
        5,
      ),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: pick('params' as const),
      to: mostly<Drawn | 'same' | 'first'>(
        fc.oneof(
          { weight: 4, arbitrary: goodNumbers },
          { weight: 1, arbitrary: pick('same' as const, 'first' as const) },
        ),
        badNumbers,
        5,
      ),
    }),
  },
);

const wait: fc.Arbitrary<Wait> = fc.oneof(
  { weight: 5, arbitrary: fc.record({ part: anywhere(0, 0.6) }) },
  { weight: 2, arbitrary: fc.record({ seconds: pick(0, 0, 1 / 60, 0.3, 7) }) },
  {
    weight: 1,
    arbitrary: fc.record({ doubles: fc.integer({ min: 0, max: 5 }) }),
  },
);

/** Zero, before it, the sizes a page's clock and the wall clock have, and far beyond them. */
const madeAt = pick(
  0,
  0,
  -3.7,
  86_400.0003217,
  2_592_000.1234,
  1_798_550_000.0165,
  -1e9,
  2 ** 50,
  1e17,
  1e22,
  -1.7e308,
);

const life: fc.Arbitrary<Life> = fc.record({
  made: fc
    .tuple(
      mostly(goodPlace, badPlace, 6),
      madeAt,
      mostly(goodNumbers, badNumbers, 6),
      threshold,
      threshold,
    )
    .map(([x, t, numbers, restSpeed, restDelta]) => ({
      ...numbers,
      x,
      t,
      restSpeed,
      restDelta,
    })),
  moves: fc.array(fc.tuple(wait, move), { minLength: 1, maxLength: 8 }),
});

/** Where a move is looked at: parts of the way to its rest, and the doubles right after its start. */
const PARTS = [1e-9, 0.02, 0.17, 0.5, 0.83, 0.999, 1 - 1e-9, 1, 1 + 1e-9, 3];

function looks(state: SpringState, to: number): number[] {
  const { t0 } = state.segment;
  const step = spacing(t0);
  const near = [1, 2, 3, 5].map((n) => t0 + n * step);
  const end = Math.round(state.restElapsed / step);
  const last = [-1, 0, 1].map((n) => t0 + (end + n) * step);
  const way = PARTS.map((part) => t0 + part * state.restElapsed);
  return [t0, ...near, ...way, ...last, to]
    .filter((t) => t >= t0 && t <= to)
    .sort((a, b) => a - b);
}

/** The release velocity that leaves nothing of the slower of the two decays. */
function cancelling({ x0, target, stiffness, damping }: SpringSegment) {
  const half = damping / 2;
  const spread = Math.sqrt(Math.max(0, half * half - stiffness));
  const v = -(half + spread) * (x0 - target);
  return isPlace(v) ? v : 0;
}

function toEvent(
  given: Move,
  t: number,
  state: SpringState,
  first: Drawn,
): SpringEvent {
  const { segment } = state;
  const here = () => {
    const { value } = read(state, t);
    return isPlace(value) ? value : 0;
  };
  switch (given.kind) {
    case 'tick':
      return { kind: 'tick', t };
    case 'target':
      return {
        kind: 'target',
        t,
        y:
          given.y === 'same'
            ? segment.target
            : given.y === 'here'
              ? here()
              : given.y,
      };
    case 'hold':
      return { kind: 'hold', t, x: given.x === 'here' ? here() : given.x };
    case 'release':
      return {
        kind: 'release',
        t,
        v: given.v === 'cancel' ? cancelling(segment) : given.v,
      };
    case 'params': {
      const { stiffness, damping } =
        given.to === 'same' ? segment : given.to === 'first' ? first : given.to;
      return { kind: 'params', t, stiffness, damping };
    }
  }
}

/** What was given so far, and nothing worked out from it. */
interface Told {
  target: number | undefined;
  numbers: Drawn | undefined;
  born: boolean;
  held: boolean;
  told: number;
}

const inRange = (event: SpringEvent) => {
  switch (event.kind) {
    case 'tick':
      return true;
    case 'target':
      return isPlace(event.y);
    case 'hold':
      return isPlace(event.x);
    case 'release':
      return isPlace(event.v);
    case 'params':
      return isStrength(event.stiffness) && isStrength(event.damping);
  }
};

/** One event, with everything its answer and the state after it must be. */
function give(state: SpringState, event: SpringEvent, told: Told): SpringState {
  const { t } = event;
  const before = read(state, t);
  const wasHeld = told.held;
  const known =
    event.kind === 'hold' || event.kind === 'release'
      ? applies(state, event)
      : undefined;
  const { state: next, outcome } = step(state, event);
  const what = `${JSON.stringify(event)} (${event.kind}) after ${JSON.stringify(state)}`;
  const good = inRange(event);

  if (known !== undefined) expect(known, what).toBe(outcome === 'applied');

  if (event.kind === 'release' ? !wasHeld : !good) {
    const refused = event.kind !== 'release';
    if (refused) told.told = 1;
    expect(outcome, what).toBe(refused ? 'refused' : 'ignored');
    expect(next, what).toEqual({ ...state, told: told.told });
    return next;
  }
  if (outcome === 'ignored') {
    const same =
      (event.kind === 'target' && event.y === told.target) ||
      (event.kind === 'params' &&
        event.stiffness === told.numbers?.stiffness &&
        event.damping === told.numbers?.damping);
    expect(same, what).toBe(true);
    expect(next, what).toEqual(state);
    return next;
  }
  expect(outcome, what).toBe('applied');
  if (event.kind === 'tick') {
    expect(next, what).toEqual(state);
    return next;
  }

  const wasBorn = told.born;
  if (event.kind === 'target') told.target = event.y;
  if (event.kind === 'params')
    told.numbers = { stiffness: event.stiffness, damping: event.damping };
  if (event.kind === 'release' && !good) told.told = 1;
  if (event.kind !== 'params') told.born = true;
  if (event.kind === 'hold') told.held = true;
  if (event.kind === 'release') told.held = false;

  const { segment } = next;
  const now = read(next, t);
  expect(next.told, what).toBe(told.told);
  expect(segment, what).toMatchObject({
    target: told.target ?? 0,
    stiffness: told.numbers?.stiffness ?? 0,
    damping: told.numbers?.damping ?? 0,
  });

  if (told.held) {
    const x = event.kind === 'hold' ? event.x : before.value;
    expect(segment, what).toMatchObject({ mode: 'held', x0: x, v0: 0 });
    expect(now, what).toMatchObject({ value: x, velocity: 0, mode: 'held' });
    return next;
  }

  const from = {
    value: before.value,
    velocity: event.kind === 'release' && good ? event.v : before.velocity,
  };
  const { target } = told;
  const stands = target === undefined || !told.numbers || !wasBorn;
  if (stands || now.mode === 'rest') {
    const on = target === undefined ? before.value : target;
    expect(now, what).toMatchObject({ value: on, velocity: 0, mode: 'rest' });
    if (!stands) {
      const away = Math.abs(from.value - on) > next.restDelta;
      const fast = Math.abs(from.velocity) > next.restSpeed;
      expect(away || fast, `at rest at once: ${what}`).toBe(false);
    }
    return next;
  }

  expect(segment.t0, what).toBe(t);
  const scale = 1 + Math.abs(target) + Math.abs(from.value);
  expectNear(segment.x0, from.value, scale, `begins from: ${what}`);
  expectNear(segment.v0, from.velocity, 1 + Math.abs(from.velocity), what);
  expect(now, what).toMatchObject({ value: segment.x0, velocity: segment.v0 });

  if (isPlace(segment.x0) && isPlace(segment.v0)) {
    const { restSpeed, restDelta } = next;
    const { x0, v0, stiffness, damping } = segment;
    const made = { x: target, t, stiffness, damping, restSpeed, restDelta };
    const held = step(born(made), { kind: 'hold', t, x: x0 }).state;
    const plain = step(held, { kind: 'release', t, v: v0 }).state;
    expect(next.restElapsed, `the same move, begun plainly: ${what}`).toBe(
      plain.restElapsed,
    );
  }
  return next;
}

function begin({ made }: Life): readonly [SpringState, Told] {
  const { x, stiffness, damping, restSpeed, restDelta } = made;
  const target = isPlace(x) ? x : undefined;
  const good = isStrength(stiffness) && isStrength(damping);
  const boxes = isStrength(restSpeed) && isStrength(restDelta);
  const state = born(made);
  const told: Told = {
    target,
    numbers: good ? { stiffness, damping } : undefined,
    born: target !== undefined,
    held: false,
    told: target !== undefined && good && boxes ? 0 : 1,
  };
  expect(state).toMatchObject({
    segment: {
      mode: 'rest',
      x0: target ?? 0,
      v0: 0,
      target: target ?? 0,
      stiffness: good ? stiffness : 0,
      damping: good ? damping : 0,
    },
    restSpeed: isStrength(restSpeed) ? restSpeed : 0.01,
    restDelta: isStrength(restDelta) ? restDelta : 0.01,
    told: told.told,
  });
  return [state, told];
}

const later = (wait: Wait, state: SpringState, from: number) => {
  if ('seconds' in wait) return from + wait.seconds;
  if ('doubles' in wait) return from + wait.doubles * spacing(from);
  const { mode, t0 } = state.segment;
  if (mode !== 'moving') return from + wait.part;
  return Math.max(from, t0 + wait.part * state.restElapsed);
};

/** Lives a life with every state frozen, looks at every move, and gives back every state it had. */
function live(it: Life): SpringState[] {
  const [first, told] = begin(it);
  let state = freeze(first);
  let t = it.made.t;
  const states = [state];
  const seen: (readonly [SpringReading, SpringReading])[] = [];
  const look = (at: number) => {
    const reading = judge(state, at);
    seen.push([reading, { ...reading }]);
    return reading;
  };

  for (const [wait, given] of it.moves) {
    const at = later(wait, state, t);
    looks(state, at).forEach(look);
    const event = toEvent(given, at, state, it.made);
    // reads ahead of an event that comes before them
    const ahead = [at, at + 0.01, at + 1];
    ahead.forEach((when) => read(state, when));
    state = freeze(give(state, event, told));
    ahead.forEach(look);
    states.push(state);
    t = at;
  }

  let rested = false;
  const rest = [...looks(state, 1.7e308), t + 1e9].filter((at) => at >= t);
  for (const at of rest.sort((a, b) => a - b)) {
    const { mode } = look(at);
    if (rested) expect(mode).toBe('rest');
    rested ||= mode === 'rest';
  }
  for (const [reading, then] of seen) expect(reading).toEqual(then);
  return states;
}

describe('the pure model of a spring, against its equation and a record of what it was given', () => {
  const SEED = 20261230;

  it('the judge: four moves whose closed forms are short come out as those', () => {
    const from = { mode: 'moving', x0: 1, v0: 0, target: 0, t0: 0 } as const;
    const at = (stiffness: number, damping: number, t: number) =>
      solved({ ...from, stiffness, damping }, t);
    expect(at(100, 20, 0.2).d).toBeCloseTo(3 * Math.exp(-2), 14);
    expect(at(1, 1e-12, Math.PI).d).toBeCloseTo(-1, 11);
    expect(at(1, 1e6, 1e6).d).toBeCloseTo(Math.exp(-1), 11);
    expect(at(25, 6, 0.5).d).toBeCloseTo(
      Math.exp(-1.5) * (Math.cos(2) + 0.75 * Math.sin(2)),
      14,
    );
  });

  it('every reading, every answer and every rest is right in 2500 random lives', () => {
    const reached = { moving: 0, rest: 0, held: 0, told: 0, unborn: 0 };
    fc.assert(
      fc.property(life, (one) => {
        for (const { segment, told, born } of live(one)) {
          reached[segment.mode]++;
          if (told) reached.told++;
          if (!born) reached.unborn++;
        }
      }),
      { seed: SEED, numRuns: 2500 },
    );
    expect(Math.min(...Object.values(reached))).toBeGreaterThan(400);
  });

  const now = { seconds: 0 };
  const thrown = (made: Life['made'], x: number, v: number) =>
    live({
      made,
      moves: [
        [now, { kind: 'hold', x }],
        [now, { kind: 'release', v }],
      ],
    });

  it('a throw that leaves nothing of the slow decay is not followed for what rounding leaves of it', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 30 }),
        fc.integer({ min: 40, max: 5000 }),
        fc.integer({ min: -(2 ** 27), max: 2 ** 27 }),
        sized(-12, -3),
        (slow, fast, x, box) => {
          // in whole numbers the slow part is exactly 0
          const numbers = { stiffness: slow * fast, damping: slow + fast };
          const boxes = { restSpeed: box, restDelta: box };
          thrown({ x: 0, t: 0, ...numbers, ...boxes }, x, -fast * x);
        },
      ),
      { seed: SEED + 2, numRuns: 400 },
    );
  });

  it('a move that begins a hair outside the box in which it rests is not at rest there', () => {
    fc.assert(
      fc.property(
        anywhere(0.01, 500),
        anywhere(0.001, 50),
        (stiffness, edge) => {
          const mode = (x: number, v: number) => {
            const wide = { restSpeed: 1e6, restDelta: 1e6 };
            const box = x ? { restDelta: edge } : { restSpeed: edge };
            const made = { x: 0, t: 0, stiffness, damping: 5, ...wide, ...box };
            const held = step(born(made), { kind: 'hold', t: 0, x }).state;
            const flying = step(held, { kind: 'release', t: 0, v }).state;
            return read(flying, 0).mode;
          };
          expect(mode(0, nextUp(edge))).toBe('moving');
          expect(mode(nextUp(edge), 0)).toBe('moving');
        },
      ),
      { seed: SEED + 3, numRuns: 5000 },
    );
  });

  it('a move is over exactly on its rest instant, and not one double before it', () => {
    let state = born({
      x: 0,
      t: 0,
      stiffness: 100,
      damping: 20,
      restSpeed: 0.01,
      restDelta: 0.01,
    });
    state = step(state, { kind: 'hold', x: 100, t: 0 }).state;
    state = step(state, { kind: 'release', v: 0, t: 0 }).state;
    const over = state.restElapsed;

    expect(read(state, over)).toMatchObject({ mode: 'rest', frame: false });
    expect(moves(state, over)).toBe(false);

    const before = nextDown(over);
    expect(read(state, before)).toMatchObject({ mode: 'moving', frame: true });
    expect(moves(state, before)).toBe(true);
  });

  it('a move made so late that it decays by a good part from one double to the next', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 34, max: 95 }),
        anywhere(1.2, 5),
        sized(0, 12),
        sized(-12, -2),
        (size, pace, x, box) => {
          const t = 2 ** size;
          const rate = pace / spacing(t);
          const damping = Math.max(4 * rate, 10);
          const numbers = { stiffness: rate * damping, damping };
          thrown({ x: 0, t, ...numbers, restSpeed: 1, restDelta: box }, x, 0);
        },
      ),
      { seed: SEED + 4, numRuns: 1000 },
    );
  });

  it('two springs side by side do what each does alone', () => {
    fc.assert(
      fc.property(life, life, (one, other) => {
        const events = (of: Life) => {
          let state = born(of.made);
          let t = of.made.t;
          return of.moves.map(([wait, given]) => {
            t = later(wait, state, t);
            const event = toEvent(given, t, state, of.made);
            state = step(state, event).state;
            return event;
          });
        };
        const given = [events(one), events(other)];
        const alone = given.map((list, i) =>
          list.reduce<SpringState[]>(
            (states, event) => [
              ...states,
              step(states[states.length - 1], event).state,
            ],
            [born([one, other][i].made)],
          ),
        );
        const beside = [[born(one.made)], [born(other.made)]];
        for (let n = 0; n < Math.max(...given.map((g) => g.length)); n++)
          given.forEach((list, i) => {
            if (n >= list.length) return;
            const states = beside[i];
            states.push(step(states[states.length - 1], list[n]).state);
          });
        expect(beside).toEqual(alone);
      }),
      { seed: SEED + 1, numRuns: 500 },
    );
  });

  it('long lives: 600 events, 500 of them under one hand, and 20,000 reads of one move', () => {
    const many = (n: number, one: (i: number) => Move): Life['moves'] =>
      Array.from({ length: n }, (_, i) => [{ seconds: 0.01 }, one(i)] as const);
    const made = { x: 0, t: 0, stiffness: 100, damping: 4, ...REST_BOX };
    live({ made, moves: many(500, (i) => ({ kind: 'hold', x: i })) });
    const states = live({
      made,
      moves: many(600, (i) => ({ kind: 'target', y: i % 2 ? 50 : -50 })),
    });
    const last = freeze(states[states.length - 1]);
    const t = last.segment.t0 + 0.1;
    const first = read(last, t);
    for (let i = 0; i < 20_000; i++) read(last, t + (i % 7) * 0.01);
    expect(read(last, t)).toEqual(first);
    judge(last, t);
  });
});

/** Milliseconds between two frames of a page, at the rates screens have. */
const RATES = [1000 / 30, 1000 / 60, 1000 / 120];

/** A clock whose frames and time move when the test says so. */
function handClock(start: number) {
  let present = start;
  let pending: ((t: number) => void) | undefined;
  const clock = createFrameClock({
    now: () => present,
    request: (frame) => {
      pending = frame;
      return () => {
        pending = undefined;
      };
    },
  });
  return {
    clock,
    present: () => present,
    pending: () => pending !== undefined,
    pass: (ms: number) => {
      present += ms;
    },
    /** A frame that began `back` ago. Nothing when none is scheduled. */
    frame: (back = 0) => {
      const run = pending;
      pending = undefined;
      run?.(present - back);
      return run !== undefined;
    },
  };
}

type HandClock = ReturnType<typeof handClock>;

/** What a spring's functions answer at one time. */
interface Answers {
  readonly target: number;
  readonly numbers: Drawn;
}

/**
 * What a spring on a clock must show, from the rules alone: a change waits for the next frame or the
 * next hand, a hand acts at the present or at the latest instant its spring was given, and the pure
 * model does the rest.
 */
class Expected {
  private state: SpringState | undefined;
  private birth = 0;
  private given: Answers;
  private seen: Answers;
  private latest = -Infinity;
  private waits = false;
  warned = false;
  gone = false;

  constructor(
    private readonly now: () => number,
    private readonly live: () => Answers,
    private readonly box: typeof REST_BOX,
  ) {
    this.given = this.seen = live();
  }

  private at() {
    return Math.max(this.now(), this.latest);
  }

  private tell(act: SpringAct, at: number) {
    if (!this.state) return;
    const t = (at - this.birth) / 1000;
    this.state = step(this.state, { ...act, t }).state;
    this.warned ||= this.state.told > 0;
  }

  private take(at: number) {
    this.waits = false;
    this.given = this.seen;
    this.tell({ kind: 'target', y: this.seen.target }, at);
    this.tell({ kind: 'params', ...this.seen.numbers }, at);
  }

  private make() {
    this.given = this.seen = this.live();
    this.birth = this.now();
    const { target: x, numbers } = this.given;
    this.state = born({ ...numbers, ...this.box, x, t: 0 });
    this.warned ||= this.state.told > 0;
  }

  flush() {
    if (this.gone) return;
    if (!this.state) return this.make();
    this.seen = this.live();
    const { given, seen } = this;
    const same =
      Object.is(given.target, seen.target) &&
      Object.is(given.numbers.stiffness, seen.numbers.stiffness) &&
      Object.is(given.numbers.damping, seen.numbers.damping);
    if (same) return;
    if (this.state.segment.mode === 'held') this.take(this.at());
    else this.waits = true;
  }

  frame() {
    if (this.waits) this.take(this.at());
  }

  hold(x: number, present: number) {
    if (this.gone) return;
    if (!isPlace(x)) {
      this.warned = true;
      return;
    }
    if (!this.state) this.make();
    const at = Math.max(present, this.at());
    if (this.waits) this.take(at);
    this.latest = at;
    this.tell({ kind: 'hold', x }, at);
  }

  release(v: number, present: number) {
    if (this.gone || this.state?.segment.mode !== 'held') return;
    this.seen = this.live();
    this.latest = Math.max(present, this.at());
    this.take(this.latest);
    this.tell({ kind: 'release', v }, this.latest);
  }

  destroy() {
    this.gone = true;
    this.waits = false;
    this.state = undefined;
  }

  reading() {
    if (this.state) {
      const t = (this.at() - this.birth) / 1000;
      const { value, velocity, atRest } = read(this.state, t);
      return { value, velocity, atRest };
    }
    const { target } = this.live();
    return { value: isPlace(target) ? target : 0, velocity: 0, atRest: true };
  }

  asks() {
    return (
      this.waits || (!!this.state && !this.reading().atRest && !this.held())
    );
  }

  held() {
    return this.state?.segment.mode === 'held';
  }
}

type Act =
  | { readonly do: 'frame'; readonly back: number }
  | { readonly do: 'pass'; readonly ms: number }
  | { readonly do: 'flush' }
  | { readonly do: 'target'; readonly to: number }
  | { readonly do: 'numbers'; readonly to: Drawn }
  | { readonly do: 'hold'; readonly which: number; readonly x: number }
  | { readonly do: 'release'; readonly which: number; readonly v: number }
  | {
      readonly do: 'throw';
      readonly which: number;
      readonly x: number;
      readonly v: number;
    }
  | { readonly do: 'destroy'; readonly which: number };

const which = fc.nat({ max: 3 });
const pixel = fc.oneof(pick(0, 100, -40), anywhere(-300, 300));
const appNumbers = fc.oneof(
  {
    weight: 6,
    arbitrary: pick<Drawn>(
      { stiffness: 170, damping: 26 },
      { stiffness: 100, damping: 20 },
      { stiffness: 400, damping: 8 },
      { stiffness: 60, damping: 40 },
    ),
  },
  { weight: 1, arbitrary: pick<Drawn>({ stiffness: 170, damping: 0 }) },
);
const speed = fc.oneof(pick(0, 800, -800), anywhere(-2000, 2000), pick(NaN));

const act: fc.Arbitrary<Act> = fc.oneof(
  {
    weight: 9,
    arbitrary: fc.record({ do: pick('frame' as const), back: pick(0, 0, 3) }),
  },
  {
    weight: 5,
    arbitrary: fc.record({
      do: pick('pass' as const),
      ms: pick(4, 1000 / 60, 1000 / 120, 60, 700),
    }),
  },
  { weight: 4, arbitrary: fc.record({ do: pick('flush' as const) }) },
  {
    weight: 4,
    arbitrary: fc.record({
      do: pick('target' as const),
      to: mostly(pixel, pick(NaN, 1e13)),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({ do: pick('numbers' as const), to: appNumbers }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      do: pick('hold' as const),
      which,
      x: mostly(pixel, pick(NaN, 1e13)),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({ do: pick('release' as const), which, v: speed }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      do: pick('throw' as const),
      which,
      x: pixel,
      v: speed,
    }),
  },
  { weight: 1, arbitrary: fc.record({ do: pick('destroy' as const), which }) },
);

/** Four springs on one clock: two follow the same target, the third the first, the fourth the third. */
function troupe(start: number) {
  const hand = handClock(start);
  const target = signal(0);
  const numbers = signal<Drawn>({ stiffness: 170, damping: 26 });
  const root = TestBed.inject(EnvironmentInjector);
  const scopes = Array.from({ length: 4 }, () =>
    createEnvironmentInjector([], root),
  );
  const springs: SpringSignal[] = [];
  const expected: Expected[] = [];
  // in a wide box the order of two changes at one instant can decide between a move and a rest
  const wide = { restSpeed: 4000, restDelta: 600 };
  const follows: (number | undefined)[] = [undefined, undefined, 0, 2];

  follows.forEach((leader, i) => {
    springs.push(
      spring(() => (leader === undefined ? target() : springs[leader]()), {
        stiffness: () => numbers().stiffness,
        damping: () => numbers().damping,
        ...(i === 1 ? wide : REST_BOX),
        clock: hand.clock,
        injector: scopes[i],
      }),
    );
    expected.push(
      new Expected(
        () => hand.clock.now(),
        () => ({
          target:
            leader === undefined ? target() : expected[leader].reading().value,
          numbers: numbers(),
        }),
        i === 1 ? wide : REST_BOX,
      ),
    );
  });

  const flush = () => {
    TestBed.tick();
    expected.forEach((e) => e.flush());
  };
  return { hand, target, numbers, scopes, springs, expected, flush };
}

type Troupe = ReturnType<typeof troupe>;

function play(all: Troupe, given: Act) {
  const { hand, target, numbers, scopes, springs, expected, flush } = all;
  switch (given.do) {
    case 'frame':
      if (hand.frame(given.back)) expected.forEach((e) => e.frame());
      return flush();
    case 'pass':
      return hand.pass(given.ms);
    case 'flush':
      return flush();
    case 'target':
      return target.set(given.to);
    case 'numbers':
      return numbers.set(given.to);
    case 'hold':
      springs[given.which].hold(given.x);
      return expected[given.which].hold(given.x, hand.present());
    case 'release':
      springs[given.which].release(given.v);
      return expected[given.which].release(given.v, hand.present());
    case 'throw':
      springs[given.which].hold(given.x);
      springs[given.which].release(given.v);
      expected[given.which].hold(given.x, hand.present());
      return expected[given.which].release(given.v, hand.present());
    case 'destroy':
      if (expected[given.which].gone) return;
      scopes[given.which].destroy();
      return expected[given.which].destroy();
  }
}

const shown = (s: SpringSignal) => ({
  value: s(),
  velocity: s.velocity(),
  atRest: s.atRest(),
});

/** Frames at one rate until `until`, and one at `until` itself. */
function framesTo(hand: HandClock, until: number, every: readonly number[]) {
  for (let i = 0; ; i++) {
    const ms = every[i % every.length];
    if (hand.present() + ms >= until) break;
    hand.pass(ms);
    hand.frame();
    TestBed.tick();
  }
  hand.pass(until - hand.present());
  hand.frame();
  TestBed.tick();
}

describe('spring() on a clock driven by hand, against the pure model', () => {
  const SEED = 20261231;
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  it('four springs, two of them followers, show what the rules give after every one of 30 steps', () => {
    const reached = { moving: 0, held: 0, ahead: 0, idle: 0, warned: 0 };
    fc.assert(
      fc.property(
        fc.array(act, { minLength: 5, maxLength: 30 }),
        pick(0, 5_000.25, 86_400_000.3),
        fc.boolean(),
        (acts, start, flushed) => {
          warn.mockClear();
          const all = troupe(start);
          const { hand, springs, expected, scopes } = all;
          if (flushed) all.flush();
          acts.forEach((given, i) => {
            play(all, given);
            // every third step is not read, so a read is never what makes a step right
            if (i % 3 === 2) return;
            const after = `after step ${i}, ${given.do}`;
            expect(springs.map(shown), after).toEqual(
              expected.map((e) => e.reading()),
            );
            const asks = expected.some((e) => e.asks());
            expect(hand.pending(), `a frame is asked for ${after}`).toBe(asks);
            if (!asks) reached.idle++;
            if (expected.some((e) => e.held())) reached.held++;
            if (expected.some((e) => !e.held() && e.asks())) reached.moving++;
            if (hand.present() > hand.clock.now()) reached.ahead++;
          });
          const warned = expected.filter((e) => e.warned).length;
          expect(warn).toHaveBeenCalledTimes(warned);
          reached.warned += warned;
          scopes.forEach((scope, i) => {
            if (!expected[i].gone) scope.destroy();
          });
          expect(hand.pending()).toBe(false);
        },
      ),
      { seed: SEED, numRuns: 3000 },
    );
    expect(Math.min(...Object.values(reached))).toBeGreaterThan(300);
  });

  /** What happens to one spring at the times of a list, each time with a frame. */
  const moment = fc.record({
    after: fc.oneof(pick(40, 100, 250), anywhere(5, 900)),
    to: pixel,
    numbers: fc.option(appNumbers, { nil: undefined }),
    thrown: fc.option(fc.record({ x: pixel, v: speed }), {
      nil: undefined,
      freq: 2,
    }),
  });
  const single = (start: number) => {
    const hand = handClock(start);
    const target = signal(0);
    const numbers = signal<Drawn>({ stiffness: 170, damping: 26 });
    const s = spring(target, {
      stiffness: () => numbers().stiffness,
      damping: () => numbers().damping,
      clock: hand.clock,
      injector: TestBed.inject(EnvironmentInjector),
    });
    TestBed.tick();
    return { hand, target, numbers, s };
  };

  it('a read at one time gives one value at any frame rate', () => {
    let moving = 0;
    fc.assert(
      fc.property(
        fc.array(moment, { minLength: 1, maxLength: 5 }),
        fc.array(anywhere(1, 90), { minLength: 3, maxLength: 9 }),
        (moments, uneven) => {
          const at = (every: readonly number[]) => {
            const { hand, target, numbers, s } = single(1000);
            const seen: unknown[] = [];
            for (const { after, to, numbers: next, thrown } of moments) {
              framesTo(hand, hand.present() + after, every);
              seen.push(shown(s));
              if (thrown) {
                s.hold(thrown.x);
                s.release(thrown.v);
              }
              target.set(to);
              if (next) numbers.set(next);
              TestBed.tick();
              hand.frame();
              TestBed.tick();
              seen.push(shown(s));
              if (!s.atRest()) moving++;
            }
            framesTo(hand, hand.present() + 90, every);
            return [...seen, shown(s)];
          };
          const alone = at([1e9]);
          for (const every of [...RATES.map((ms) => [ms]), uneven])
            expect(at(every)).toEqual(alone);
        },
      ),
      { seed: SEED + 1, numRuns: 120 },
    );
    expect(moving).toBeGreaterThan(300);
  });

  it('a target or numbers that change in mid flight keep the value and the speed', () => {
    let bent = 0;
    fc.assert(
      fc.property(
        fc.array(moment, { minLength: 1, maxLength: 5 }),
        pick(...RATES),
        (moments, every) => {
          // the second spring gets every change but the last one of the moment they are compared at
          moments.forEach((_, last) => {
            const [changed, left] = [true, false].map((changes) => {
              const { hand, target, numbers, s } = single(0);
              moments.slice(0, last + 1).forEach((m, i) => {
                framesTo(hand, hand.present() + m.after, [every]);
                if (i === last && !changes) return;
                target.set(m.to);
                if (m.numbers) numbers.set(m.numbers);
                TestBed.tick();
                hand.frame();
              });
              return shown(s);
            });
            if (changed.atRest || left.atRest) return;
            bent++;
            expect(changed).toEqual(left);
          });
        },
      ),
      { seed: SEED + 2, numRuns: 300 },
    );
    expect(bent).toBeGreaterThan(200);
  });
});
