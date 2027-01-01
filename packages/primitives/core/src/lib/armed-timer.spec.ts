import {
  computed,
  createEnvironmentInjector,
  EnvironmentInjector,
  PLATFORM_ID,
  signal,
} from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { armedTimer, type ArmedTimerRequest } from './armed-timer';
import { type DeadlineArm } from './concurrent/settlement-deadline';

const MAX_TIMEOUT = 2_147_483_647;

type Timer = {
  readonly ms: number;
  readonly fire: () => void;
  cancelled: boolean;
};

/** Fires only by hand, so a fire after a cancel is a cancel that came too late. */
function fakeClock() {
  const timers: Timer[] = [];
  const arm: DeadlineArm = (fire, ms) => {
    const timer: Timer = { ms, fire, cancelled: false };
    timers.push(timer);
    return () => {
      timer.cancelled = true;
    };
  };
  return { arm, timers, live: () => timers.filter((t) => !t.cancelled) };
}

function setup<T>(
  initial: ArmedTimerRequest<T> | undefined,
  equal?: (a: T, b: T) => boolean,
) {
  const clock = fakeClock();
  const request = signal(initial);
  const fired = armedTimer(request, {
    arm: clock.arm,
    equal,
    injector: TestBed.inject(EnvironmentInjector),
  });
  TestBed.tick();
  return {
    ...clock,
    request,
    fired,
    ask: (next: ArmedTimerRequest<T> | undefined) => {
      request.set(next);
      TestBed.tick();
    },
  };
}

describe('armedTimer', () => {
  describe('arming', () => {
    it('arms the asked timer once and answers its identity when it fires', () => {
      const { timers, fired } = setup({ id: 'a', ms: 100 });
      expect(timers.map((t) => t.ms)).toEqual([100]);
      expect(fired()).toBeUndefined();

      timers[0].fire();
      expect(fired()).toBe('a');
    });

    it('arms nothing while no timer is asked for', () => {
      const { timers, fired } = setup<string>(undefined);
      expect(timers).toHaveLength(0);
      expect(fired()).toBeUndefined();
    });

    it('cancels the old timer and arms the new one on a new identity', () => {
      const { timers, ask } = setup({ id: 'a', ms: 100 });
      ask({ id: 'b', ms: 200 });
      expect(timers.map((t) => [t.ms, t.cancelled])).toEqual([
        [100, true],
        [200, false],
      ]);
    });

    it('cancels on undefined, and arms again when the identity comes back', () => {
      const { timers, live, ask } = setup({ id: 'a', ms: 100 });
      ask(undefined);
      expect(timers).toHaveLength(1);
      expect(live()).toHaveLength(0);

      ask({ id: 'a', ms: 100 });
      expect(timers).toHaveLength(2);
      expect(live()).toHaveLength(1);
    });
  });

  describe('the same identity', () => {
    it('neither cancels nor arms again, also with another duration', () => {
      const { timers, live, ask } = setup({ id: 'a', ms: 100 });
      ask({ id: 'a', ms: 100 });
      ask({ id: 'a', ms: 5 });
      expect(timers).toHaveLength(1);
      expect(live()).toHaveLength(1);
    });

    it('arms nothing after it has fired', () => {
      const { timers, fired, ask } = setup({ id: 'a', ms: 100 });
      timers[0].fire();
      TestBed.tick();
      ask({ id: 'a', ms: 100 });
      ask({ id: 'a', ms: 5 });
      expect(timers).toHaveLength(1);
      expect(fired()).toBe('a');
    });

    it('is told by the given equal', () => {
      const { timers, live, ask } = setup(
        { id: { run: 1 }, ms: 100 },
        (a, b) => a.run === b.run,
      );
      ask({ id: { run: 1 }, ms: 100 });
      expect(timers).toHaveLength(1);
      expect(live()).toHaveLength(1);

      ask({ id: { run: 2 }, ms: 100 });
      expect(timers).toHaveLength(2);
      expect(live()).toHaveLength(1);
    });

    it('is told by Object.is by default', () => {
      const { timers, ask } = setup({ id: NaN, ms: 100 });
      ask({ id: NaN, ms: 100 });
      expect(timers).toHaveLength(1);
      ask({ id: 0, ms: 100 });
      ask({ id: -0, ms: 100 });
      expect(timers).toHaveLength(3);
    });

    it('does not notify the output when it fires again', () => {
      const { timers, fired, ask } = setup(
        { id: { run: 1 }, ms: 100 },
        (a, b) => a.run === b.run,
      );
      timers[0].fire();
      const first = fired();
      ask(undefined);
      ask({ id: { run: 1 }, ms: 100 });
      timers[1].fire();
      expect(fired()).toBe(first);
    });
  });

  describe('a late fire', () => {
    it('is answered when the cancel came too late', () => {
      const { timers, fired, ask } = setup({ id: 'a', ms: 100 });
      ask({ id: 'b', ms: 100 });
      timers[0].fire();
      expect(fired()).toBe('a');

      timers[1].fire();
      expect(fired()).toBe('b');
    });

    it('is answered when no timer is asked for any more', () => {
      const { timers, fired, ask } = setup({ id: 'a', ms: 100 });
      ask(undefined);
      timers[0].fire();
      expect(fired()).toBe('a');
    });

    it('is answered between a change and the next effect run', () => {
      const { timers, fired, request } = setup({ id: 'a', ms: 100 });
      request.set({ id: 'b', ms: 100 });
      timers[0].fire();
      expect(fired()).toBe('a');

      TestBed.tick();
      expect(timers).toHaveLength(2);
    });
  });

  describe('durations', () => {
    it.each([MAX_TIMEOUT + 1, MAX_TIMEOUT + 0.5, Infinity, -Infinity, NaN, -1])(
      'never arms %d, and still cancels the timer before it',
      (ms) => {
        const { timers, live, fired, ask } = setup({ id: 'a', ms: 100 });
        expect(() => ask({ id: 'b', ms })).not.toThrow();
        expect(timers).toHaveLength(1);
        expect(live()).toHaveLength(0);
        expect(fired()).toBeUndefined();
      },
    );

    it('keeps a refused identity refused when only its duration changes', () => {
      const { timers, ask } = setup({ id: 'a', ms: Infinity });
      ask({ id: 'a', ms: 100 });
      expect(timers).toHaveLength(0);

      ask({ id: 'b', ms: 100 });
      expect(timers).toHaveLength(1);
    });

    it('arms the longest duration setTimeout can hold', () => {
      const { timers } = setup({ id: 'a', ms: MAX_TIMEOUT });
      expect(timers.map((t) => t.ms)).toEqual([MAX_TIMEOUT]);
    });

    it('hands 0 to the scheduler and does not fire in the effect', () => {
      const { timers, fired } = setup({ id: 'a', ms: 0 });
      expect(timers.map((t) => t.ms)).toEqual([0]);
      expect(fired()).toBeUndefined();
    });
  });

  describe('derivation', () => {
    it('arms from the effect only, never from a read', () => {
      const { arm, timers } = fakeClock();
      let runs = 0;
      const fired = armedTimer(
        () => {
          runs++;
          return { id: 'a', ms: 100 };
        },
        { arm, injector: TestBed.inject(EnvironmentInjector) },
      );
      const reader = computed(() => fired());
      reader();
      fired();
      expect(timers).toHaveLength(0);
      expect(runs).toBe(0);

      TestBed.tick();
      reader();
      fired();
      TestBed.tick();
      expect(timers).toHaveLength(1);
      expect(runs).toBe(1);
    });

    it('does not depend on what the scheduler reads', () => {
      const { arm, timers, live } = fakeClock();
      const speed = signal(1);
      armedTimer(() => ({ id: 'a', ms: 100 }), {
        arm: (fire, ms) => arm(fire, ms * speed()),
        injector: TestBed.inject(EnvironmentInjector),
      });
      TestBed.tick();
      speed.set(2);
      TestBed.tick();
      expect(timers).toHaveLength(1);
      expect(live()).toHaveLength(1);
    });
  });

  describe('scope and platform', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    const child = (platform = 'browser') =>
      createEnvironmentInjector(
        [{ provide: PLATFORM_ID, useValue: platform }],
        TestBed.inject(EnvironmentInjector),
      );

    it('runs on setTimeout by default, and a 0 fires in a later turn', () => {
      const request = signal({ id: 'a', ms: 100 });
      const fired = TestBed.runInInjectionContext(() => armedTimer(request));
      TestBed.tick();
      vi.advanceTimersByTime(99);
      expect(fired()).toBeUndefined();
      vi.advanceTimersByTime(1);
      expect(fired()).toBe('a');

      request.set({ id: 'b', ms: 0 });
      TestBed.tick();
      expect(fired()).toBe('a');
      vi.advanceTimersByTime(0);
      expect(fired()).toBe('b');
    });

    it('leaves no timer when its scope ends', () => {
      const injector = child();
      const fired = armedTimer(() => ({ id: 'a', ms: 100 }), { injector });
      TestBed.tick();
      expect(vi.getTimerCount()).toBe(1);

      injector.destroy();
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(1000);
      expect(fired()).toBeUndefined();
    });

    it('arms nothing on the server', () => {
      const { arm, timers } = fakeClock();
      const fired = armedTimer(() => ({ id: 'a', ms: 100 }), {
        arm,
        injector: child('server'),
      });
      TestBed.tick();
      expect(timers).toHaveLength(0);
      expect(fired()).toBeUndefined();
    });
  });
});
