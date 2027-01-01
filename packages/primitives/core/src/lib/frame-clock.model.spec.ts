import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { createFrameClock, type FrameClock } from './frame-clock';
import { createSpringSeat, type SpringSeat } from './spring-seat';

// Does everyone on a frame clock get the right instant, once, and only then?
//
// Seats on one clock are asked, dropped, told of a change, held, let go and destroyed, between frames
// that begin before and after those calls. A record beside them keeps, for every seat, only what was
// given: whether it asks, waits or is held, and the latest time a hand carried. After every step the
// clock must show what the record says: its time, whether a frame is pending, which changes were
// taken and at which instant, and where each seat is read.
//
// Every run of up to four steps over two seats is walked. Longer ones are drawn, with fixed seeds.
//
// NON-COVERAGE:
// - callbacks that ask, drop or throw inside a frame, and the order they are called in: the unit
//   tests have those
// - a real frame source, and a time that is not finite

vi.setConfig({ testTimeout: 60_000 });

type Step =
  | {
      readonly do: 'ask' | 'drop' | 'changed' | 'destroy';
      readonly seat: number;
    }
  | {
      readonly do: 'hold' | 'release';
      readonly seat: number;
      readonly t: number;
    }
  | { readonly do: 'frame'; readonly t: number }
  /** Another caller of the clock, with an ask and no callback, comes or goes. */
  | { readonly do: 'other' };

interface Given {
  asks: boolean;
  waits: boolean;
  held: boolean;
  gone: boolean;
  /** The latest time a hand of this seat carried. */
  hand: number;
}

/** What a seat was called with: a change taken, or a frame. */
type Call = readonly ['take' | 'frame', seat: number, at: number];

class Stage {
  private pending: ((t: number) => void) | undefined;
  private readonly clock: FrameClock;
  private readonly seats: SpringSeat[];
  private calls: Call[] = [];
  private endOther: (() => void) | undefined;

  now: number;
  readonly given: Given[];

  constructor(start: number, count: number) {
    this.now = start;
    this.clock = createFrameClock({
      now: () => start,
      request: (frame) => {
        if (this.pending) throw new Error('a second frame was requested');
        this.pending = frame;
        return () => {
          this.pending = undefined;
        };
      },
    });
    const each = Array.from({ length: count }, (_, i) => i);
    this.seats = each.map((i) =>
      createSpringSeat(this.clock, {
        take: (at) => this.calls.push(['take', i, at]),
        frame: (at) => this.calls.push(['frame', i, at]),
      }),
    );
    this.given = each.map(() => ({
      asks: false,
      waits: false,
      held: false,
      gone: false,
      hand: -Infinity,
    }));
  }

  /** Where a seat is: never before the clock, never before its own hand. */
  instant({ gone, hand }: Given) {
    return gone ? this.now : Math.max(this.now, hand);
  }

  scheduled() {
    return !!this.endOther || this.given.some((g) => g.asks || g.waits);
  }

  /** Whether the step can happen: a release needs a hand, a frame needs someone who asks. */
  allows(step: Step) {
    if (step.do === 'other') return true;
    if (step.do === 'frame') return this.scheduled();
    const { gone, held } = this.given[step.seat];
    return !gone && (step.do !== 'release' || held);
  }

  private take(i: number, at: number): Call[] {
    const { waits } = this.given[i];
    this.given[i].waits = false;
    return waits ? [['take', i, at]] : [];
  }

  play(step: Step, firstRead = 0) {
    this.calls = [];
    let want: Call[] = [];
    let answer: number | undefined;
    let wanted: number | undefined;

    if (step.do === 'other') {
      if (this.endOther) this.endOther();
      this.endOther = this.endOther ? undefined : this.clock.request();
    } else if (step.do === 'frame') {
      this.now = Math.max(this.now, step.t);
      want = this.given.flatMap((g, i): Call[] => {
        const at = this.instant(g);
        return g.asks || g.waits ? [...this.take(i, at), ['frame', i, at]] : [];
      });
      const run = this.pending;
      this.pending = undefined;
      run?.(step.t);
    } else {
      const seat = this.seats[step.seat];
      const given = this.given[step.seat];
      switch (step.do) {
        case 'ask':
          given.asks = true;
          seat.ask();
          break;
        case 'drop':
          given.asks = false;
          seat.drop();
          break;
        case 'changed':
          given.waits ||= !given.held;
          seat.changed();
          break;
        case 'destroy':
          given.asks = given.waits = given.held = false;
          given.gone = true;
          seat.destroy();
          break;
        default:
          wanted = Math.max(step.t, this.instant(given));
          want = this.take(step.seat, wanted);
          given.held = step.do === 'hold';
          given.hand = wanted;
          answer = seat.call(step.t, step.do);
      }
    }

    if (answer !== wanted)
      throw new Error(`the hand acts at ${answer}, wanted ${wanted}`);
    const sorted = (calls: readonly Call[]) =>
      [...calls].sort((a, b) => a[1] - b[1]).join(' ');
    if (sorted(this.calls) !== sorted(want))
      throw new Error(`called ${sorted(this.calls)}, wanted ${sorted(want)}`);
    this.look(firstRead);
  }

  /** Every read, a different one first each time. */
  look(firstRead: number) {
    const reads: (readonly [string, () => unknown, unknown])[] = [
      ['now', () => this.clock.now(), this.now],
      ['a frame is pending', () => !!this.pending, this.scheduled()],
      ...this.given.flatMap((g, i) => {
        const at = this.instant(g);
        const kept = g.asks || g.waits || g.held || at > this.now;
        const seat = this.seats[i];
        return [
          [`where seat ${i} is read`, () => seat.readAt(), at] as const,
          [`seat ${i} is tracked`, () => seat.tracked(), kept] as const,
        ];
      }),
    ];
    for (let i = 0; i < reads.length; i++) {
      const [what, get, right] = reads[(i + firstRead) % reads.length];
      const got = get();
      if (got !== right) throw new Error(`${what}: ${got}, wanted ${right}`);
    }
  }
}

function walk(start: number, count: number, steps: readonly Step[]) {
  const stage = new Stage(start, count);
  stage.look(steps.length);
  let played = 0;
  for (const step of steps) {
    if (!stage.allows(step)) continue;
    stage.play(step, played++);
  }
  return played;
}

/** Times around the clock's: before it, at it, a hair after it, and further on. */
const shift = fc.oneof(
  { weight: 3, arbitrary: fc.constantFrom(0, 1, 4, 1000 / 60) },
  { weight: 2, arbitrary: fc.constantFrom(-0.4, -3, -(2 ** -21), 2 ** -20) },
  { weight: 1, arbitrary: fc.double({ min: -20, max: 60, noNaN: true }) },
);

type Drawn = readonly [Step['do'], seat: number, shift: number];

const drawn = (seats: number): fc.Arbitrary<Drawn> =>
  fc.tuple(
    fc.oneof(
      { weight: 5, arbitrary: fc.constant('frame' as const) },
      { weight: 3, arbitrary: fc.constantFrom('hold', 'release') },
      { weight: 5, arbitrary: fc.constantFrom('changed', 'ask', 'drop') },
      { weight: 1, arbitrary: fc.constant('other' as const) },
    ) as fc.Arbitrary<Step['do']>,
    fc.nat({ max: seats - 1 }),
    shift,
  );

/** The drawn steps with their times counted from a present that goes on, and an end for some seats. */
function timed(start: number, steps: readonly Drawn[], ends: number): Step[] {
  let present = start;
  const life = steps.map(([kind, seat, ms]): Step => {
    present += Math.max(0, ms);
    const t = present + Math.min(0, ms);
    if (kind === 'frame') return { do: kind, t };
    if (kind === 'other') return { do: kind };
    return kind === 'hold' || kind === 'release'
      ? { do: kind, seat, t }
      : { do: kind, seat };
  });
  const middle = Math.floor(life.length / 2);
  const end = Array.from({ length: ends }, (_, seat): Step => ({
    do: 'destroy',
    seat,
  }));
  return [...life.slice(0, middle), ...end, ...life.slice(middle)];
}

describe('seats on a frame clock, against a record of what they were given', () => {
  const SEED = 20261230;

  it('every run of up to four steps over two seats', () => {
    const at = [-1, 0, 1, 2];
    const all: Step[] = [
      { do: 'other' },
      ...at.map((t): Step => ({ do: 'frame', t })),
      ...[0, 1].flatMap((seat): Step[] => [
        { do: 'ask', seat },
        { do: 'drop', seat },
        { do: 'changed', seat },
        { do: 'destroy', seat },
        ...at.map((t): Step => ({ do: 'hold', seat, t })),
        { do: 'release', seat, t: 0 },
        { do: 'release', seat, t: 1 },
      ]),
    ];
    let runs = 0;
    const extend = (steps: readonly Step[]) => {
      for (const next of all) {
        // the steps before this one were compared when they were the last
        const stage = new Stage(0, 2);
        steps.forEach((step, i) => stage.play(step, i));
        if (!stage.allows(next)) continue;
        const longer = [...steps, next];
        try {
          stage.play(next, runs++);
        } catch (error) {
          throw new Error(JSON.stringify(longer), { cause: error });
        }
        if (longer.length < 4) extend(longer);
      }
    };
    extend([]);
    expect(runs).toBeGreaterThan(50_000);
  });

  it('3000 random lives, at the sizes of time a page and a wall clock have', () => {
    const starts = fc.constantFrom(0, -50, 5_000.25, 86_400_000.3, 1.7985e12);
    let played = 0;
    fc.assert(
      fc.property(
        starts,
        fc.array(drawn(4), { minLength: 5, maxLength: 60 }),
        fc.nat({ max: 2 }),
        (start, steps, ends) => {
          played += walk(start, 4, timed(start, steps, ends));
        },
      ),
      { seed: SEED, numRuns: 3000 },
    );
    expect(played).toBeGreaterThan(20_000);
  });

  it('a crowd of 60 seats through 1200 steps', () => {
    fc.assert(
      fc.property(
        fc.array(drawn(60), { minLength: 1200, maxLength: 1200 }),
        (steps) => void walk(0, 60, timed(0, steps, 5)),
      ),
      { seed: SEED + 1, numRuns: 4 },
    );
  });

  it('long runs of one kind: 500 holds, 500 changes, 1000 frames behind a hand', () => {
    const times = (n: number, step: (i: number) => Step) =>
      Array.from({ length: n }, (_, i) => step(i));
    walk(0, 2, [
      { do: 'ask', seat: 1 },
      ...times(500, (i) => ({ do: 'hold', seat: 0, t: i / 8 })),
      { do: 'changed', seat: 0 },
      { do: 'release', seat: 0, t: 5000 },
      { do: 'drop', seat: 1 },
      ...times(500, () => ({ do: 'changed', seat: 1 })),
      { do: 'changed', seat: 0 },
      { do: 'ask', seat: 1 },
      ...times(1000, (i) => ({ do: 'frame', t: i })),
      { do: 'changed', seat: 0 },
      { do: 'frame', t: 4999 },
      { do: 'frame', t: 5001 },
    ]);
  });

  it('240 seats with a change and an instant of their own, taken by one frame', () => {
    const each = (step: (seat: number) => Step) =>
      Array.from({ length: 240 }, (_, seat) => step(seat));
    walk(0, 240, [
      ...each((seat) => ({ do: 'hold', seat, t: 5 + seat })),
      ...each((seat) => ({ do: 'release', seat, t: 0 })),
      ...each((seat) => ({ do: 'changed', seat })),
      { do: 'frame', t: 100 },
      { do: 'frame', t: 300 },
    ]);
  });
});
