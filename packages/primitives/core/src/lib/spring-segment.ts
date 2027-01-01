/** The pure model of the spring: a step over a state that is never changed in place. Time is in seconds. */

/** What the segment was when it was last written. A `moving` one comes to rest by time alone. */
export type SpringMode = 'rest' | 'held' | 'moving';

/** Where the value was, how fast it moved, where it is going, since when, and by which numbers. */
export interface SpringSegment {
  readonly mode: SpringMode;
  readonly x0: number;
  readonly v0: number;
  readonly target: number;
  readonly t0: number;
  readonly stiffness: number;
  readonly damping: number;
}

/** What a spring is made with. Any number is taken; one outside the domain is refused. */
export interface SpringConfig {
  /** The first target. */
  readonly x: number;
  /** The time it is made at. No later event and no read is before it. */
  readonly t: number;
  readonly stiffness: number;
  readonly damping: number;
  readonly restSpeed: number;
  readonly restDelta: number;
}

/** What can happen to a spring. */
export type SpringAct =
  | { readonly kind: 'tick' }
  | { readonly kind: 'target'; readonly y: number }
  | { readonly kind: 'hold'; readonly x: number }
  | { readonly kind: 'release'; readonly v: number }
  | {
      readonly kind: 'params';
      readonly stiffness: number;
      readonly damping: number;
    };

/** An act and the instant it takes effect at. Times never go down. */
export type SpringEvent = SpringAct & { readonly t: number };

export type SpringOutcome = 'applied' | 'ignored' | 'refused';

/** What a reader sees at one time. */
export interface SpringReading {
  readonly value: number;
  readonly velocity: number;
  readonly atRest: boolean;
  readonly mode: SpringMode;
  /** Whether the spring needs another frame. True exactly while it moves. */
  readonly frame: boolean;
}

export interface SpringState {
  readonly segment: SpringSegment;
  /** How long after `t0` a moving segment comes to rest. Kept as a duration: added to `t0` it could round away. */
  readonly restElapsed: number;
  readonly restSpeed: number;
  readonly restDelta: number;
  readonly hasTarget: boolean;
  readonly hasNumbers: boolean;
  readonly born: boolean;
  /** 0 until the first refusal, 1 from then on. */
  readonly told: number;
}

export interface SpringStep {
  readonly state: SpringState;
  readonly outcome: SpringOutcome;
}

interface Motion {
  /** The distance to the target, signed. */
  readonly d: number;
  readonly v: number;
}

type Numbers = Pick<SpringSegment, 'stiffness' | 'damping'>;

/** What the double `product` of `a * b` lost to rounding, exactly (Dekker's split). */
function lostInProduct(a: number, b: number, product: number): number {
  const high = (n: number) => {
    const wide = 134217729 * n;
    return wide - (wide - n);
  };
  const aHigh = high(a);
  const bHigh = high(b);
  const aLow = a - aHigh;
  const bLow = b - bHigh;
  return aHigh * bHigh - product + aHigh * bLow + aLow * bHigh + aLow * bLow;
}

/** `stiffness - (damping / 2)^2` as a sum of two doubles, so nothing is lost near the critical ratio. */
function regimeGap(stiffness: number, sigma: number) {
  const square = sigma * sigma;
  const rough = stiffness - square;
  const taken = rough - stiffness;
  const lost =
    stiffness -
    (rough - taken) -
    (square + taken) -
    lostInProduct(sigma, sigma, square);
  const gap = rough + lost;
  return { gap, tail: rough - gap + lost };
}

/**
 * The parts of the solution: `d = decay * (d0 * fromPlace + v0 * odd)` and
 * `v = decay * (v0 * fromSpeed - stiffness * d0 * odd)`. The only place the three regimes differ.
 */
function parts({ stiffness, damping }: Numbers, elapsed: number) {
  const sigma = damping / 2;
  const { gap, tail } = regimeGap(stiffness, sigma);

  if (gap > 0) {
    // A lightly damped spring turns up to 1e20 radians before it rests. The phase is kept as two
    // doubles, or its rounding would be many whole turns.
    const omega = Math.sqrt(gap);
    const square = omega * omega;
    const omegaTail =
      (gap - square - lostInProduct(omega, omega, square) + tail) / (2 * omega);
    const phase = omega * elapsed;
    const slip = lostInProduct(omega, elapsed, phase) + omegaTail * elapsed;
    const cos =
      Math.cos(phase) * Math.cos(slip) - Math.sin(phase) * Math.sin(slip);
    const sin =
      Math.sin(phase) * Math.cos(slip) + Math.cos(phase) * Math.sin(slip);
    const odd = sin / omega;
    return {
      decay: Math.exp(-sigma * elapsed),
      odd,
      fromPlace: cos + sigma * odd,
      fromSpeed: cos - sigma * odd,
    };
  }

  // `stiffness / (sigma + spread)` is `sigma - spread` without the cancellation.
  const spread = Math.sqrt(-gap);
  const slow = stiffness / (sigma + spread);
  const odd =
    spread === 0 ? elapsed : -Math.expm1(-2 * spread * elapsed) / (2 * spread);
  return {
    decay: Math.exp(-slow * elapsed),
    odd,
    fromPlace: 1 + slow * odd,
    fromSpeed: Math.exp(-2 * spread * elapsed) - slow * odd,
  };
}

function closedForm(segment: SpringSegment, elapsed: number): Motion {
  const { x0, v0, target, stiffness } = segment;
  const d0 = x0 - target;
  if (elapsed === 0) return { d: d0, v: v0 };

  const { decay, odd, fromPlace, fromSpeed } = parts(segment, elapsed);
  return {
    d: decay * (d0 * fromPlace + v0 * odd),
    v: decay * (v0 * fromSpeed - stiffness * d0 * odd),
  };
}

/**
 * How long after `t0` the segment comes to rest: when its energy is a quarter of the smallest energy
 * on the rest box's edge. Energy never grows, so the motion stays inside the box from there on; the
 * quarter keeps rounding away from the edge, so a start outside the box is never at rest.
 *
 * A box can be smaller than what rounding leaves of two large terms that cancel. `reach` bounds those
 * terms: the start distance, and how far the start speed alone can carry. What is left under `1e-13`
 * of it is rounding, not motion.
 *
 * An energy past what a double holds rests at once.
 */
function restsAfter(
  segment: SpringSegment,
  restSpeed: number,
  restDelta: number,
): number {
  const { x0, v0, target, stiffness, damping } = segment;
  const reach =
    Math.abs(x0 - target) +
    Math.abs(v0) / Math.max(Math.sqrt(stiffness), damping / 2);
  const rounding = 1e-13 * reach;
  const edge = Math.min(
    restSpeed * restSpeed,
    stiffness * restDelta * restDelta,
  );
  const still = Math.max(edge, stiffness * rounding * rounding) / 4;
  const energy = (elapsed: number) => {
    const { d, v } = closedForm(segment, elapsed);
    return v * v + stiffness * d * d;
  };

  const first = energy(0);
  if (first <= still || !Number.isFinite(first)) return 0;

  let before = 0;
  let after = 1 / Math.sqrt(stiffness);
  while (!(energy(after) <= still)) {
    before = after;
    after *= 2;
    if (!Number.isFinite(after)) return 0;
  }
  for (;;) {
    const middle = before + (after - before) / 2;
    if (!(middle > before && middle < after)) return after;
    if (energy(middle) <= still) after = middle;
    else before = middle;
  }
}

/** Whether a target, a held value or a release velocity is inside the domain. */
export const isPlace = (n: number) => Math.abs(n) <= 1e12;

/** Whether a stiffness, a damping or a rest threshold is inside the domain. */
export const isStrength = (n: number) => n >= 1e-12 && n <= 1e12;

const areNumbers = (n: Numbers) =>
  isStrength(n.stiffness) && isStrength(n.damping);

/** A spring at rest on its first target. Never throws. */
export function born(config: SpringConfig): SpringState {
  const hasTarget = isPlace(config.x);
  const hasNumbers = areNumbers(config);
  const areThresholds =
    isStrength(config.restSpeed) && isStrength(config.restDelta);
  const birthplace = hasTarget ? config.x : 0;

  return {
    segment: {
      mode: 'rest',
      x0: birthplace,
      v0: 0,
      target: birthplace,
      t0: config.t,
      stiffness: hasNumbers ? config.stiffness : 0,
      damping: hasNumbers ? config.damping : 0,
    },
    restElapsed: 0,
    restSpeed: isStrength(config.restSpeed) ? config.restSpeed : 0.01,
    restDelta: isStrength(config.restDelta) ? config.restDelta : 0.01,
    hasTarget,
    hasNumbers,
    born: hasTarget,
    told: hasTarget && hasNumbers && areThresholds ? 0 : 1,
  };
}

/** Whether the spring moves at `t`, which is never before the last event. Costs a comparison. */
export function moves(state: SpringState, t: number): boolean {
  const { mode, t0 } = state.segment;
  return mode === 'moving' && t - t0 < state.restElapsed;
}

/** What a reader sees at `t`, which is never before the last event. */
export function read(state: SpringState, t: number): SpringReading {
  const { segment } = state;
  const { mode, x0, target, t0 } = segment;
  if (mode === 'held')
    return { value: x0, velocity: 0, atRest: false, mode, frame: false };
  // Not `target`: a spring let go before it had one rests where the hand put it.
  if (mode === 'rest')
    return { value: x0, velocity: 0, atRest: true, mode, frame: false };

  if (!moves(state, t))
    return {
      value: target,
      velocity: 0,
      atRest: true,
      mode: 'rest',
      frame: false,
    };

  const elapsed = t - t0;
  const { d, v } = closedForm(segment, elapsed);
  return {
    value: elapsed === 0 ? x0 : target + d,
    velocity: v,
    atRest: false,
    mode,
    frame: true,
  };
}

function restAt(state: SpringState, t: number, x: number): SpringState {
  return {
    ...state,
    segment: { ...state.segment, mode: 'rest', x0: x, v0: 0, t0: t },
  };
}

/** Opens a segment at `t` from a value and a velocity, toward the target and with the numbers in force. */
function begin(
  state: SpringState,
  t: number,
  x: number,
  v: number,
): SpringState {
  const { segment, restSpeed, restDelta } = state;
  if (!state.hasTarget) return restAt(state, t, x);
  if (!state.hasNumbers) return restAt(state, t, segment.target);

  const opened: SpringSegment = {
    ...segment,
    mode: 'moving',
    x0: x,
    v0: v,
    t0: t,
  };
  const restElapsed = restsAfter(opened, restSpeed, restDelta);
  return restElapsed === 0
    ? restAt(state, t, segment.target)
    : { ...state, segment: opened, restElapsed };
}

function change(
  state: SpringState,
  t: number,
  to: Partial<Pick<SpringSegment, 'target'> & Numbers>,
): SpringState {
  const now = read(state, t);
  const next = { ...state, segment: { ...state.segment, ...to } };
  return next.segment.mode === 'held'
    ? next
    : begin(next, t, now.value, now.velocity);
}

const applied = (state: SpringState): SpringStep => ({
  state,
  outcome: 'applied',
});

const ignored = (state: SpringState): SpringStep => ({
  state,
  outcome: 'ignored',
});

const refused = (state: SpringState): SpringStep => ({
  state: { ...state, told: 1 },
  outcome: 'refused',
});

/** Takes one event and gives the next state. The state it is given stays as it is. */
export function step(state: SpringState, event: SpringEvent): SpringStep {
  const { segment } = state;
  const { t } = event;
  switch (event.kind) {
    case 'tick':
      return applied(state);

    case 'target': {
      const { y } = event;
      if (!isPlace(y)) return refused(state);
      if (state.hasTarget && y === segment.target) return ignored(state);
      if (state.born)
        return applied(change({ ...state, hasTarget: true }, t, { target: y }));
      return applied(
        restAt(
          {
            ...state,
            hasTarget: true,
            born: true,
            segment: { ...segment, target: y },
          },
          t,
          y,
        ),
      );
    }

    case 'params': {
      const { stiffness, damping } = event;
      if (!areNumbers(event)) return refused(state);
      if (stiffness === segment.stiffness && damping === segment.damping)
        return ignored(state);
      return applied(
        change({ ...state, hasNumbers: true }, t, { stiffness, damping }),
      );
    }

    case 'hold':
      if (!isPlace(event.x)) return refused(state);
      return applied({
        ...state,
        born: true,
        segment: { ...segment, mode: 'held', x0: event.x, v0: 0, t0: t },
      });

    case 'release': {
      if (segment.mode !== 'held') return ignored(state);
      const inDomain = isPlace(event.v);
      return applied(
        begin(
          inDomain ? state : { ...state, told: 1 },
          t,
          segment.x0,
          inDomain ? event.v : 0,
        ),
      );
    }
  }
}

/** Whether a `hold` or a `release` would be applied. Known without an instant, and changes nothing. */
export function applies(
  state: SpringState | undefined,
  act: Extract<SpringAct, { readonly kind: 'hold' | 'release' }>,
): boolean {
  return act.kind === 'hold' ? isPlace(act.x) : state?.segment.mode === 'held';
}
