import {
  Component,
  computed,
  createEnvironmentInjector,
  effect,
  EnvironmentInjector,
  input,
  PLATFORM_ID,
  signal,
  viewChild,
} from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { createFrameClock, frameClock, type FrameClock } from './frame-clock';
import { spring, type SpringOptions } from './spring';
import { createSpringSeat } from './spring-seat';

/** Frames and time by hand, with a count of what the clock was asked for. */
function handClock(start = 0) {
  let present = start;
  let pending: ((t: number) => void) | undefined;
  let requests = 0;
  const real = createFrameClock({
    now: () => present,
    request: (frame) => {
      requests++;
      pending = frame;
      return () => {
        pending = undefined;
      };
    },
  });
  let touches = 0;
  let asks = 0;
  const clock: FrameClock = {
    now: real.now,
    request: () => {
      asks++;
      return real.request();
    },
    onFrame: (frame) => {
      asks++;
      return real.onFrame(frame);
    },
    touch: () => {
      touches++;
      return real.touch();
    },
  };
  return {
    clock,
    pending: () => pending !== undefined,
    counts: () => ({ requests, touches, asks }),
    /** Time passes, with no frame. */
    setPresent: (t: number) => {
      present = t;
    },
    /** A frame that began at `t`. Does nothing when none is scheduled. */
    frame: (t: number) => {
      present = Math.max(present, t);
      const run = pending;
      pending = undefined;
      run?.(t);
    },
  };
}

type Hand = ReturnType<typeof handClock>;

// a damping ratio of exactly 1, so the motion has a short closed form of its own below
const CRITICAL = { stiffness: 100, damping: 20 };

/** Where a critical spring is, `ms` after it left `from` for `to` with a velocity. */
function criticalAt(ms: number, from: number, to: number, velocity = 0) {
  const t = ms / 1000;
  const d = from - to;
  return to + (d + (velocity + 10 * d) * t) * Math.exp(-10 * t);
}

const root = () => TestBed.inject(EnvironmentInjector);
const flush = () => TestBed.tick();

function make(
  hand: Hand,
  target: () => number,
  options: Partial<SpringOptions> = {},
) {
  return spring(target, {
    ...CRITICAL,
    clock: hand.clock,
    injector: root(),
    ...options,
  });
}

/** A born spring at rest on `initial`. */
function setup(initial = 0, options: Partial<SpringOptions> = {}, start = 0) {
  const hand = handClock(start);
  const target = signal(initial);
  const s = make(hand, target, options);
  flush();
  return {
    ...hand,
    hand,
    target,
    s,
    go: (to: number) => {
      target.set(to);
      flush();
    },
  };
}

describe('spring', () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  describe('a move', () => {
    it('follows the closed form from the first frame after the change', () => {
      const { s, go, frame } = setup(0);
      go(100);
      frame(16);
      expect(s()).toBe(0);
      for (const t of [32, 48, 200, 217, 500]) {
        frame(t);
        expect(s()).toBeCloseTo(criticalAt(t - 16, 0, 100), 9);
        expect(s.atRest()).toBe(false);
      }
    });

    it('comes to rest on the target exactly, and stops asking', () => {
      const { s, go, frame, pending } = setup(0);
      go(100);
      let frames = 0;
      for (let t = 16; pending() && t < 10_000; t += 16) {
        frame(t);
        frames++;
        expect(pending()).toBe(!s.atRest());
      }
      expect(frames).toBeGreaterThan(10);
      expect(s()).toBe(100);
      expect(s.velocity()).toBe(0);
      expect(s.atRest()).toBe(true);
    });

    it('keeps its value and its velocity when the target changes on the way', () => {
      const { s, go, frame } = setup(0);
      go(100);
      frame(0);
      frame(80);
      go(-50);
      frame(96);
      const value = criticalAt(96, 0, 100);
      expect(s()).toBeCloseTo(value, 9);
      const velocity = s.velocity();
      expect(velocity).toBeGreaterThan(0);

      frame(112);
      expect(s()).toBeCloseTo(criticalAt(16, value, -50, velocity), 9);
    });

    it('starts where it stood after a minute with no frame', () => {
      const { s, go, frame, setPresent } = setup(0);
      setPresent(60_000);
      go(100);
      expect(s()).toBe(0);
      frame(60_010);
      expect(s()).toBe(0);
      frame(60_026);
      expect(s()).toBeCloseTo(criticalAt(16, 0, 100), 9);
    });

    it('takes a gap between frames as real time', () => {
      const { s, go, frame } = setup(0);
      go(100);
      frame(0);
      frame(16);
      frame(416);
      expect(s()).toBeCloseTo(criticalAt(416, 0, 100), 9);
      frame(60_000);
      expect(s()).toBe(100);
      expect(s.atRest()).toBe(true);
    });

    it.each([
      [170, 8],
      [100, 20],
      [170, 60],
    ])('reads the same late as early (%d, %d)', (stiffness, damping) => {
      const late = 1e7;
      const run = (start: number, step: number) => {
        const { s, go, frame } = setup(0, { stiffness, damping }, start);
        go(1000);
        const values: number[] = [];
        for (let i = 0; i < 60; i++) {
          frame(start + i * step);
          values.push(s());
        }
        return values;
      };
      // whole milliseconds are exact at both times, so nothing at all may differ
      expect(run(late, 16)).toEqual(run(0, 16));

      const early = run(0, 16.667);
      run(late, 16.667).forEach((value, i) => {
        const scale = 1 + 1000 + Math.abs(early[i]) + 1000;
        expect(Math.abs(value - early[i])).toBeLessThan(1e-9 * scale);
      });
    });
  });

  describe('frames', () => {
    it('are not asked for at rest or under a hand, read or not', () => {
      const { s, counts, pending, hand } = setup(5);
      make(hand, () => 1);
      flush();
      s();
      s.velocity();
      s.atRest();
      expect(pending()).toBe(false);

      s.hold(3);
      s();
      expect(s.atRest()).toBe(false);
      expect(s.velocity()).toBe(0);
      expect(pending()).toBe(false);
      expect(counts().requests).toBe(0);
    });

    it('are asked for until the move ends, also when nobody reads', () => {
      const { go, frame, pending, s } = setup(0);
      go(100);
      let last = 0;
      for (let t = 0; pending() && t < 10_000; t += 16) {
        frame(t);
        last = t;
      }
      expect(last).toBeGreaterThan(500);
      expect(last).toBeLessThan(5000);
      expect(s()).toBe(100);
    });

    it('are never asked for by a read', () => {
      const { s, target, counts } = setup(0);
      const reader = computed(() => [s(), s.velocity(), s.atRest()]);
      reader();
      target.set(100);
      const before = counts();
      reader();
      s();
      expect(counts()).toEqual(before);
    });

    it('are dropped when a hand takes a moving spring', () => {
      const { s, go, frame, pending, setPresent } = setup(0);
      go(100);
      frame(0);
      frame(16);
      setPresent(20);
      s.hold(40);
      expect(pending()).toBe(false);
      expect(s()).toBe(40);
    });

    it('move a value beside one that only follows its target', () => {
      const { s: a, go, hand, frame } = setup(0);
      const b = make(hand, () => a() * 2);
      flush();
      go(100);
      for (let t = 0; t < 4000; t += 16) {
        frame(t);
        flush();
      }
      expect(a()).toBe(100);
      expect(b()).toBe(200);
      expect(hand.pending()).toBe(false);
    });
  });

  describe('numbers outside the range', () => {
    it.each([0, -1, NaN, Infinity, 1e-13, 1e13])(
      'are refused as a stiffness or a damping of %d',
      (bad) => {
        const stiffness = signal(100);
        const { s, go, frame, pending } = setup(0, { stiffness });
        go(100);
        frame(0);
        frame(16);
        stiffness.set(bad);
        flush();
        frame(32);
        expect(s()).toBeCloseTo(criticalAt(32, 0, 100), 9);
        expect(warn).toHaveBeenCalledTimes(1);

        for (let t = 48; pending() && t < 10_000; t += 16) frame(t);
        expect(s()).toBe(100);
      },
    );

    it.each([NaN, Infinity, 1e13, -1e13])(
      'are refused as a target of %d',
      (bad) => {
        const { s, go, frame, pending } = setup(7);
        go(bad);
        frame(16);
        expect(s()).toBe(7);
        expect(pending()).toBe(false);
        expect(warn).toHaveBeenCalledTimes(1);
      },
    );

    it('at birth leave a spring that stands on its target, with one warning', () => {
      const damping = signal(0);
      const { s, go, frame, pending } = setup(10, { damping });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain('damping 0');
      expect(s()).toBe(10);

      go(50);
      frame(16);
      expect(s()).toBe(50);
      expect(pending()).toBe(false);

      damping.set(NaN);
      flush();
      frame(32);
      damping.set(20);
      flush();
      frame(48);
      go(100);
      frame(64);
      frame(80);
      expect(s()).toBeCloseTo(criticalAt(16, 50, 100), 9);
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('as a first target read 0, and the first good one is where it starts', () => {
      const { s, go, frame } = setup(NaN);
      expect(s()).toBe(0);
      expect(warn.mock.calls[0][0]).toContain('target NaN');

      go(80);
      frame(16);
      expect(s()).toBe(80);
      expect(s.atRest()).toBe(true);
    });

    it('as a threshold fall back to 0.01', () => {
      const bad = setup(0, { restDelta: 0, restSpeed: NaN });
      const good = setup(0);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain('restSpeed NaN, restDelta 0');
      for (const { go } of [bad, good]) go(100);
      for (let t = 0; t < 4000; t += 16) {
        bad.frame(t);
        good.frame(t);
        expect(bad.s.atRest()).toBe(good.s.atRest());
      }
      expect(good.s.atRest()).toBe(true);
    });

    it('warn nothing on a clean spring, and once for each spring', () => {
      const { s, hand } = setup(0);
      const other = make(hand, () => 0);
      flush();
      expect(warn).not.toHaveBeenCalled();

      s.hold(NaN);
      s.hold(Infinity);
      expect(warn).toHaveBeenCalledTimes(1);
      other.hold(NaN);
      expect(warn).toHaveBeenCalledTimes(2);
    });

    it('let go with no speed when the velocity is refused', () => {
      const { s, frame } = setup(0);
      s.hold(50);
      s.release(NaN);
      expect(s.velocity()).toBe(0);
      frame(16);
      expect(s()).toBeCloseTo(criticalAt(16, 50, 0), 9);
      expect(warn).toHaveBeenCalledTimes(1);
    });
  });

  describe('a waiting change', () => {
    it('is taken with the target first and then the numbers', () => {
      // by the old numbers the new target is inside the wide rest box, by the new ones it is not
      const stiffness = signal(1);
      const { s, target, frame, pending } = setup(0, {
        stiffness,
        restDelta: 10,
        restSpeed: 10,
      });
      target.set(1);
      stiffness.set(1e4);
      flush();
      frame(16);
      expect(s()).toBe(1);
      expect(s.atRest()).toBe(true);
      expect(pending()).toBe(false);
    });

    it('moves when the numbers came a frame before the target', () => {
      const stiffness = signal(1);
      const { s, go, frame } = setup(0, {
        stiffness,
        restDelta: 10,
        restSpeed: 10,
      });
      stiffness.set(1e4);
      flush();
      frame(16);
      go(1);
      frame(32);
      expect(s()).toBe(0);
      expect(s.atRest()).toBe(false);
    });

    it('carries the values the effect saw', () => {
      const { s, go, target, frame } = setup(0);
      go(100);
      target.set(-100);
      frame(0);
      frame(16);
      expect(s()).toBeCloseTo(criticalAt(16, 0, 100), 9);
    });

    it('that is taken back before the frame moves nothing', () => {
      const { s, go, frame, pending } = setup(0);
      go(100);
      go(0);
      frame(16);
      expect(s()).toBe(0);
      expect(s.atRest()).toBe(true);
      expect(pending()).toBe(false);
    });

    it('is taken by a hold that comes before the frame', () => {
      const { s, go, frame, pending, setPresent } = setup(0);
      go(100);
      setPresent(5);
      s.hold(20);
      expect(s()).toBe(20);
      expect(pending()).toBe(false);
      s.release();
      frame(21);
      expect(s()).toBeCloseTo(criticalAt(16, 20, 100), 9);
    });
  });

  describe('calls that are not applied', () => {
    it('read no present, tell the clock nothing and change nothing', () => {
      const { s, go, frame, counts, setPresent } = setup(0);
      go(100);
      frame(0);
      frame(16);
      const before = { ...counts(), value: s(), velocity: s.velocity() };

      setPresent(1000);
      s.release(500);
      s.hold(NaN);
      s.hold(1e13);
      expect({ ...counts(), value: s(), velocity: s.velocity() }).toEqual(
        before,
      );

      frame(32);
      expect(s()).toBeCloseTo(criticalAt(32, 0, 100), 9);
    });

    it('change nothing under a hand either', () => {
      const { s, counts, frame, setPresent } = setup(0);
      setPresent(10);
      s.hold(50);
      const before = counts();
      s.hold(NaN);
      expect(counts()).toEqual(before);
      expect(s()).toBe(50);

      s.release();
      frame(26);
      expect(s()).toBeCloseTo(criticalAt(16, 50, 0), 9);
    });
  });

  describe('before the first flush', () => {
    it('reads its live target at rest, and asks for nothing', () => {
      const hand = handClock();
      const target = signal(5);
      const s = make(hand, target);
      expect([s(), s.velocity(), s.atRest()]).toEqual([5, 0, true]);
      target.set(6);
      expect(s()).toBe(6);
      target.set(NaN);
      expect(s()).toBe(0);
      expect(hand.counts()).toEqual({ requests: 0, touches: 0, asks: 0 });
    });

    it('moves the same whether or not it was read there', () => {
      const run = (reads: boolean) => {
        const hand = handClock();
        const target = signal(5);
        const s = make(hand, target);
        if (reads) {
          s();
          s.velocity();
          s.atRest();
        }
        target.set(10);
        if (reads) s();
        flush();
        target.set(100);
        flush();
        return [0, 16, 32, 200].map((t) => {
          hand.frame(t);
          return s();
        });
      };
      const quiet = run(false);
      expect(quiet[0]).toBe(10);
      expect(run(true)).toEqual(quiet);
    });

    it('takes a hold, and ignores a release and a hold it refuses', () => {
      const hand = handClock();
      const s = make(hand, () => 5);
      s.release(100);
      s.hold(NaN);
      expect(s()).toBe(5);
      expect(hand.counts().touches).toBe(0);
      expect(warn).toHaveBeenCalledTimes(1);

      s.hold(40);
      expect(s()).toBe(40);
      expect(s.atRest()).toBe(false);
      s.hold(Infinity);
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('works in a component with a required input', () => {
      @Component({ selector: 'mm-child', template: `{{ x() }}` })
      class Child {
        readonly to = input.required<number>();
        readonly x = spring(this.to, { stiffness: 100, damping: 20 });
      }
      @Component({
        imports: [Child],
        template: `<mm-child [to]="7" />|{{ child()?.x() }}`,
      })
      class Parent {
        readonly child = viewChild(Child);
      }
      const fixture = TestBed.createComponent(Parent);
      fixture.detectChanges();
      expect(fixture.nativeElement.textContent).toBe('7|7');
      expect(fixture.componentInstance.child()?.x.atRest()).toBe(true);
    });
  });

  describe('a hold before the first flush', () => {
    type Change = 'target' | 'stiffness';

    const start = () => {
      const hand = handClock();
      const target = signal(0);
      const stiffness = signal(400);
      const s = make(hand, target, { stiffness });
      return { hand, target, stiffness, s };
    };

    it.each<Change>(['target', 'stiffness'])(
      'and a release there, then a new %s: it starts where the hand left it',
      (what) => {
        const { hand, target, stiffness, s } = start();
        s.hold(50);
        s.release();
        if (what === 'target') {
          stiffness.set(100);
          target.set(100);
        } else {
          stiffness.set(100);
        }
        flush();
        hand.frame(0);
        expect(s()).toBeCloseTo(50, 9);
        expect(s.atRest()).toBe(false);
        hand.frame(16);
        const to = what === 'target' ? 100 : 0;
        expect(s()).toBeCloseTo(criticalAt(16, 50, to), 9);
      },
    );

    it.each<Change>(['target', 'stiffness'])(
      'then a new %s: the hand stays, and the release uses it',
      (what) => {
        const { hand, target, stiffness, s } = start();
        s.hold(50);
        stiffness.set(100);
        if (what === 'target') target.set(100);
        flush();
        expect(s()).toBe(50);
        expect(s.atRest()).toBe(false);
        expect(hand.counts().asks).toBe(0);

        s.release();
        hand.frame(16);
        const to = what === 'target' ? 100 : 0;
        expect(s()).toBeCloseTo(criticalAt(16, 50, to), 9);
      },
    );

    it('then no change: nothing is asked for and no reader is told', () => {
      const { hand, s } = start();
      let runs = 0;
      const reader = computed(() => {
        runs++;
        return s();
      });
      s.hold(50);
      reader();
      const before = hand.counts();
      flush();
      expect(reader()).toBe(50);
      expect(runs).toBe(1);
      expect(hand.counts()).toEqual(before);
      expect(before.asks).toBe(0);
    });
  });

  describe('a hand', () => {
    it('keeps the value while the target and the numbers change', () => {
      const damping = signal(5);
      const { s, go, frame, pending } = setup(0, { damping });
      s.hold(50);
      go(100);
      damping.set(20);
      flush();
      expect(s()).toBe(50);
      expect(pending()).toBe(false);

      s.release(300);
      expect(s.velocity()).toBe(300);
      frame(16);
      expect(s()).toBeCloseTo(criticalAt(16, 50, 100, 300), 9);
    });

    it('is told of a refused target when it comes, not at the release', () => {
      const { s, go } = setup(0);
      s.hold(50);
      go(NaN);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(s()).toBe(50);
    });

    it('flies to a target that was set in the handler that lets go', () => {
      const { s, target, frame, pending } = setup(100);
      s.hold(100);
      target.set(0);
      s.release();
      expect(pending()).toBe(true);
      frame(16);
      expect(s()).toBeCloseTo(criticalAt(16, 100, 0), 9);

      flush();
      frame(32);
      expect(s()).toBeCloseTo(criticalAt(32, 100, 0), 9);
    });

    it.each([
      ['a flick', 5, 16],
      ['a 200 ms frame', 190, 200],
      ['a hidden minute', 60_000, 60_004],
    ])('is exact at the first frame after %s', (_, released, first) => {
      const { s, frame, setPresent } = setup(0);
      s.hold(10);
      setPresent(released);
      s.hold(50);
      s.release(800);
      expect(s()).toBe(50);
      frame(first);
      expect(s()).toBeCloseTo(criticalAt(first - released, 50, 0, 800), 9);
    });

    it('waits for the frames when a frame began before it let go', () => {
      const { s, frame, setPresent, pending } = setup(0);
      s.hold(50);
      setPresent(20);
      s.release();
      frame(16);
      expect(s()).toBe(50);
      expect(s.atRest()).toBe(false);
      expect(pending()).toBe(true);
      frame(33);
      expect(s()).toBeCloseTo(criticalAt(13, 50, 0), 9);
    });

    it('gives two holds inside one frame two instants', () => {
      const { clock } = handClock();
      const seat = createSpringSeat(clock, {
        take: () => undefined,
        frame: () => undefined,
      });
      expect(seat.call(3, 'hold')).toBe(3);
      expect(seat.call(8, 'hold')).toBe(8);
      expect(seat.call(8, 'release')).toBe(8);
      expect(seat.call(2, 'hold')).toBe(8);
      expect(clock.now()).toBe(0);
    });

    it('does not move another spring', () => {
      const run = (drag: boolean) => {
        const { s, go, hand, frame, setPresent } = setup(0);
        const dragged = make(hand, () => 0);
        flush();
        go(1000);
        const values: number[] = [];
        for (let t = 0; t < 400; t += 16) {
          frame(t);
          values.push(s());
          if (drag) {
            setPresent(t + 9);
            dragged.hold(t);
            values.push(s());
            if (t % 48 === 0) dragged.release(100);
          } else {
            values.push(s());
          }
        }
        return values;
      };
      expect(run(true)).toEqual(run(false));
    });

    it('is tracked by no effect that calls it', () => {
      const { s } = setup(0);
      const x = signal(1);
      let runs = 0;
      effect(
        () => {
          if (++runs > 5) throw new Error('the effect runs itself again');
          s.hold(x());
          s.release();
          s.hold(x());
        },
        { injector: root() },
      );
      flush();
      flush();
      expect(runs).toBe(1);
      x.set(2);
      flush();
      expect(runs).toBe(2);
      expect(s()).toBe(2);
    });
  });

  describe('reactivity', () => {
    it('asks for nothing when the target is the same number again', () => {
      const hand = handClock();
      const point = signal({ x: 5 });
      make(hand, () => point().x);
      flush();
      for (let i = 0; i < 5; i++) {
        point.set({ x: 5 });
        flush();
      }
      expect(hand.counts()).toEqual({ requests: 0, touches: 0, asks: 0 });
    });

    it('takes a number that changes on the way', () => {
      const damping = signal(0.001);
      const { s, go, frame } = setup(0, { damping });
      go(100);
      frame(0);
      frame(16);
      damping.set(20);
      flush();
      frame(32);
      const value = s();
      const velocity = s.velocity();
      frame(48);
      expect(s()).toBeCloseTo(criticalAt(16, value, 100, velocity), 9);
    });

    it('reads the target once for one change over thirty frames', () => {
      const hand = handClock();
      const target = signal(0);
      let runs = 0;
      make(hand, () => {
        runs++;
        return target();
      });
      flush();
      target.set(100);
      flush();
      const before = runs;
      for (let i = 0; i < 30; i++) {
        hand.frame(i * 16);
        flush();
      }
      expect(before).toBe(2);
      expect(runs).toBe(2);
    });

    it('tells a reader once per frame while it moves, and never at rest', () => {
      const { s, go, frame, hand } = setup(0);
      const other = signal(0);
      const busy = make(hand, other, { stiffness: 1, damping: 0.01 });
      flush();
      let runs = 0;
      const reader = computed(() => {
        runs++;
        return s();
      });
      reader();
      expect(runs).toBe(1);

      go(100);
      other.set(1000);
      flush();
      reader();
      frame(0);
      reader();
      expect(runs).toBe(1);
      for (let i = 1; i <= 10; i++) {
        frame(i * 16);
        reader();
        reader();
        expect(runs).toBe(1 + i);
      }

      frame(10_000);
      reader();
      const atRest = runs;
      for (let i = 1; i <= 10; i++) {
        frame(10_000 + i * 16);
        reader();
      }
      expect(busy.atRest()).toBe(false);
      expect(runs).toBe(atRest);
    });

    it("is not worked out again by another spring's hold", () => {
      const hand = handClock();
      let reads = 0;
      const now = hand.clock.now;
      const counting: FrameClock = {
        ...hand.clock,
        now: Object.assign(() => {
          reads++;
          return now();
        }, now) as FrameClock['now'],
      };
      const target = signal(0);
      const s = make(hand, target, { clock: counting });
      const other = make(hand, () => 0);
      flush();
      target.set(100);
      flush();
      hand.frame(0);
      hand.frame(16);
      s();
      const before = reads;
      other.hold(5);
      other.release();
      s();
      s.velocity();
      s.atRest();
      expect(reads).toBe(before);
    });
  });

  describe('scope and platform', () => {
    it('reads its live target once destroyed, tells its readers and obeys no hand', () => {
      const hand = handClock();
      const scope = createEnvironmentInjector([], root());
      const target = signal(0);
      const s = make(hand, target, { injector: scope });
      const reader = computed(() => s());
      flush();
      target.set(100);
      flush();
      hand.frame(0);
      hand.frame(50);
      expect(reader()).toBeCloseTo(criticalAt(50, 0, 100), 9);
      expect(hand.pending()).toBe(true);

      scope.destroy();
      expect(hand.pending()).toBe(false);
      expect(reader()).toBe(100);
      expect([s.velocity(), s.atRest()]).toEqual([0, true]);
      target.set(40);
      expect(reader()).toBe(40);

      const before = hand.counts();
      s.hold(5);
      s.release(5);
      flush();
      expect(reader()).toBe(40);
      expect(hand.counts()).toEqual(before);
    });

    it('drops a change that waits when it is destroyed', () => {
      const hand = handClock();
      const scope = createEnvironmentInjector([], root());
      const target = signal(0);
      make(hand, target, { injector: scope });
      flush();
      target.set(100);
      flush();
      expect(hand.pending()).toBe(true);
      scope.destroy();
      expect(hand.pending()).toBe(false);
    });

    it('follows its target on the server and asks for no frame', () => {
      const hand = handClock();
      const server = createEnvironmentInjector(
        [{ provide: PLATFORM_ID, useValue: 'server' }],
        root(),
      );
      const target = signal(5);
      const s = make(hand, target, { injector: server });
      flush();
      expect([s(), s.velocity(), s.atRest()]).toEqual([5, 0, true]);
      target.set(100);
      flush();
      expect(s()).toBe(100);
      target.set(NaN);
      expect(s()).toBe(0);

      s.hold(30);
      target.set(60);
      flush();
      expect([s(), s.atRest()]).toEqual([30, false]);
      s.release(10);
      expect([s(), s.velocity(), s.atRest()]).toEqual([60, 0, true]);
      s.hold(31);
      expect(s()).toBe(31);
      expect(hand.counts().asks).toBe(0);
    });

    it('shares one frame with every other spring on its clock', () => {
      const { hand, go, target, frame, counts } = setup(0);
      const other = make(hand, () => target() * 2);
      flush();
      go(100);
      expect(counts()).toMatchObject({ requests: 1, asks: 2 });
      frame(0);
      frame(16);
      expect(counts().requests).toBe(3);
      expect(other()).toBeCloseTo(criticalAt(16, 0, 200), 9);
    });

    it('uses the application clock when none is given', () => {
      // Angular asks the page for frames too, so every pending one is run
      let frames: ((t: number) => void)[] = [];
      vi.stubGlobal('requestAnimationFrame', (f: (t: number) => void) =>
        frames.push(f),
      );
      vi.stubGlobal('cancelAnimationFrame', () => undefined);
      const frame = (t: number) => {
        const due = frames;
        frames = [];
        for (const run of due) run(t);
      };
      const target = signal(0);
      const s = spring(target, { ...CRITICAL, injector: root() });
      flush();
      target.set(100);
      flush();

      const start = performance.now() + 1000;
      frame(start);
      frame(start + 16);
      expect(frameClock(root()).now()).toBe(start + 16);
      expect(s()).toBeCloseTo(criticalAt(16, 0, 100), 6);
      vi.unstubAllGlobals();
    });
  });
});
