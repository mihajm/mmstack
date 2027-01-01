import {
  computed,
  createEnvironmentInjector,
  EnvironmentInjector,
  EventEmitter,
  NgZone,
  PLATFORM_ID,
} from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { createFrameClock, frameClock } from './frame-clock';

/** Frames and time by hand. A frame can begin at any time, also before the present. */
function setup(start = 0) {
  let present = start;
  let pending: ((t: number) => void) | undefined;
  let requests = 0;
  let cancels = 0;
  const clock = createFrameClock({
    now: () => present,
    request: (frame) => {
      if (pending) throw new Error('a second frame was requested');
      requests++;
      pending = frame;
      return () => {
        cancels++;
        pending = undefined;
      };
    },
  });
  return {
    clock,
    pending: () => pending !== undefined,
    requests: () => requests,
    cancels: () => cancels,
    setPresent: (t: number) => {
      present = t;
    },
    frame: (t: number) => {
      const run = pending;
      if (!run) throw new Error('no frame is scheduled');
      pending = undefined;
      run(t);
    },
  };
}

describe('createFrameClock', () => {
  describe('now', () => {
    it('starts at the present and is moved by frames only', () => {
      const { clock, frame, setPresent } = setup(5);
      expect(clock.now()).toBe(5);

      setPresent(50);
      clock.request();
      expect(clock.touch()).toBe(50);
      expect(clock.now()).toBe(5);

      frame(40);
      expect(clock.now()).toBe(40);
    });

    it('never goes down, and a frame before it still calls and requests the next', () => {
      const { clock, frame, pending } = setup(100);
      const called = vi.fn();
      clock.onFrame(called);

      frame(90);
      expect(clock.now()).toBe(100);
      expect(called).toHaveBeenCalledTimes(1);
      expect(pending()).toBe(true);
    });

    it('is moved before the callbacks run', () => {
      const { clock, frame } = setup();
      const seen: number[] = [];
      clock.onFrame(() => seen.push(clock.now()));
      frame(16);
      frame(32);
      expect(seen).toEqual([16, 32]);
    });
  });

  describe('asks', () => {
    it('has a frame pending exactly while an ask stands', () => {
      const { clock, frame, pending, requests, cancels } = setup();
      expect(pending()).toBe(false);

      const endA = clock.request();
      const endB = clock.onFrame(() => undefined);
      expect(requests()).toBe(1);

      frame(16);
      expect(pending()).toBe(true);
      expect(requests()).toBe(2);

      endA();
      expect(pending()).toBe(true);
      endB();
      expect(pending()).toBe(false);
      expect(cancels()).toBe(1);

      clock.request();
      expect(pending()).toBe(true);
    });

    it('requests nothing after a frame in which the last ask ended', () => {
      const { clock, frame, pending, requests } = setup();
      const end = clock.onFrame(() => end());
      frame(16);
      expect(pending()).toBe(false);
      expect(requests()).toBe(1);
    });

    it('counts two asks with one function as two', () => {
      const { clock, frame, pending } = setup();
      const called = vi.fn();
      const endA = clock.onFrame(called);
      clock.onFrame(called);
      frame(16);
      expect(called).toHaveBeenCalledTimes(2);

      endA();
      expect(pending()).toBe(true);
      frame(32);
      expect(called).toHaveBeenCalledTimes(3);
    });

    it('ends an ask once, however often it is ended', () => {
      const { clock, pending } = setup();
      const end = clock.request();
      clock.request();
      end();
      end();
      expect(pending()).toBe(true);
    });

    it('schedules nothing from a read', () => {
      const { clock, requests } = setup();
      const reader = computed(() => clock.now() + clock.touch());
      reader();
      clock.now();
      expect(requests()).toBe(0);
    });
  });

  describe('callbacks', () => {
    it('are called in the order they were added', () => {
      const { clock, frame } = setup();
      const order: string[] = [];
      clock.onFrame(() => order.push('a'));
      clock.onFrame(() => order.push('b'));
      clock.onFrame(() => order.push('c'));
      frame(16);
      expect(order).toEqual(['a', 'b', 'c']);
    });

    it('are not called by the call that adds them', () => {
      const { clock } = setup();
      const called = vi.fn();
      clock.onFrame(called);
      expect(called).not.toHaveBeenCalled();
    });

    it('are not called once another callback of the same frame ended them', () => {
      const { clock, frame } = setup();
      const called = vi.fn();
      clock.onFrame(() => end());
      const end = clock.onFrame(called);
      frame(16);
      expect(called).not.toHaveBeenCalled();
    });

    it('are first called in the next frame when they are added in one', () => {
      const { clock, frame, pending, requests } = setup();
      const called = vi.fn();
      const end = clock.onFrame(() => {
        end();
        clock.onFrame(called);
      });
      frame(16);
      expect(called).not.toHaveBeenCalled();
      expect(pending()).toBe(true);
      expect(requests()).toBe(2);

      frame(32);
      expect(called).toHaveBeenCalledTimes(1);
    });

    it('stop neither the others nor the next frame when one throws', () => {
      const { clock, frame, pending } = setup();
      const called = vi.fn();
      clock.onFrame(() => {
        throw new Error('mine');
      });
      clock.onFrame(called);

      expect(() => frame(16)).toThrow('mine');
      expect(called).toHaveBeenCalledTimes(1);
      expect(pending()).toBe(true);

      expect(() => frame(32)).toThrow('mine');
      expect(called).toHaveBeenCalledTimes(2);
    });

    it('lose no error when several throw', () => {
      const { clock, frame } = setup();
      const errors = [new Error('a'), new Error('b')];
      for (const error of errors)
        clock.onFrame(() => {
          throw error;
        });

      let thrown: unknown;
      try {
        frame(16);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(AggregateError);
      expect((thrown as AggregateError).errors).toEqual(errors);
    });
  });

  describe('destroy', () => {
    it('cancels the pending frame, and a later ask schedules nothing', () => {
      const { clock, pending, cancels, requests } = setup();
      const end = clock.request();
      clock.destroy();
      expect(pending()).toBe(false);
      expect(cancels()).toBe(1);

      clock.request();
      clock.onFrame(() => undefined);
      end();
      expect(requests()).toBe(1);
    });

    it('stops the frame it happens in', () => {
      const { clock, frame, pending } = setup();
      const called = vi.fn();
      clock.onFrame(() => clock.destroy());
      clock.onFrame(called);
      frame(16);
      expect(called).not.toHaveBeenCalled();
      expect(pending()).toBe(false);
    });
  });
});

describe('frameClock', () => {
  const root = () => TestBed.inject(EnvironmentInjector);

  /** Stands in for the page's own frames. */
  function stubPage() {
    const frames = new Map<number, (t: number) => void>();
    let id = 0;
    const request = vi.fn((frame: (t: number) => void) => {
      frames.set(++id, frame);
      return id;
    });
    vi.stubGlobal('requestAnimationFrame', request);
    vi.stubGlobal('cancelAnimationFrame', (n: number) => frames.delete(n));
    return {
      request,
      pending: () => frames.size,
      frame: (t: number) => {
        const [[n, run]] = [...frames];
        frames.delete(n);
        run(t);
      },
    };
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('answers one clock for the whole application', () => {
    const child = createEnvironmentInjector([], root());
    expect(frameClock(child)).toBe(frameClock(root()));
    expect(TestBed.runInInjectionContext(() => frameClock())).toBe(
      frameClock(root()),
    );
  });

  it('takes its frames and its time from the page', () => {
    const page = stubPage();
    const clock = frameClock(root());
    expect(page.pending()).toBe(0);

    const end = clock.request();
    expect(page.pending()).toBe(1);
    const later = clock.touch() + 1000;
    page.frame(later);
    expect(clock.now()).toBe(later);
    expect(page.pending()).toBe(1);

    end();
    expect(page.pending()).toBe(0);
    expect(Math.abs(clock.touch() - performance.now())).toBeLessThan(1000);
  });

  it('falls back to a 16 ms timeout without requestAnimationFrame', () => {
    vi.useFakeTimers();
    vi.stubGlobal('requestAnimationFrame', undefined);
    const clock = frameClock(root());
    const called = vi.fn();
    const end = clock.onFrame(called);

    vi.advanceTimersByTime(15);
    expect(called).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(called).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(16);
    expect(called).toHaveBeenCalledTimes(2);

    end();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cancels its frame when the application is destroyed', () => {
    const page = stubPage();
    const clock = frameClock(root());
    clock.request();
    expect(page.pending()).toBe(1);

    TestBed.resetTestingModule();
    expect(page.pending()).toBe(0);
    clock.request();
    expect(page.pending()).toBe(0);
  });

  it('schedules nothing on the server, and its time stands', () => {
    const page = stubPage();
    TestBed.configureTestingModule({
      providers: [{ provide: PLATFORM_ID, useValue: 'server' }],
    });
    const clock = frameClock(root());
    const start = clock.now();
    clock.request();
    clock.onFrame(() => undefined);
    expect(page.request).not.toHaveBeenCalled();
    expect(clock.now()).toBe(start);
  });

  describe('with zone.js', () => {
    /** Says where it is, as the real one would. */
    function recordingZone() {
      let where: 'inside' | 'outside' | undefined;
      const go = <T>(to: 'inside' | 'outside', fn: () => T): T => {
        const from = where;
        where = to;
        try {
          return fn();
        } finally {
          where = from;
        }
      };
      const zone = {
        hasPendingMacrotasks: false,
        hasPendingMicrotasks: false,
        isStable: true,
        onUnstable: new EventEmitter(),
        onMicrotaskEmpty: new EventEmitter(),
        onStable: new EventEmitter(),
        onError: new EventEmitter(),
        run: <T>(fn: () => T) => go('inside', fn),
        runTask: <T>(fn: () => T) => go('inside', fn),
        runGuarded: <T>(fn: () => T) => go('inside', fn),
        runOutsideAngular: <T>(fn: () => T) => go('outside', fn),
      };
      TestBed.configureTestingModule({
        providers: [{ provide: NgZone, useValue: zone }],
      });
      return { where: () => where };
    }

    it('requests every frame outside the zone and never enters it', () => {
      const { where } = recordingZone();
      const page = stubPage();
      const places: unknown[] = [];
      const inner = page.request.getMockImplementation();
      page.request.mockImplementation((frame) => {
        places.push(where());
        return inner?.(frame) ?? 0;
      });

      const called: unknown[] = [];
      frameClock(root()).onFrame(() => called.push(where()));
      page.frame(1e6);
      page.frame(2e6);
      expect(places).toEqual(['outside', 'outside', 'outside']);
      expect(called).toEqual([undefined, undefined]);
    });

    it('starts the timeout outside the zone too', () => {
      const { where } = recordingZone();
      vi.stubGlobal('requestAnimationFrame', undefined);
      const places: unknown[] = [];
      vi.stubGlobal('setTimeout', () => {
        places.push(where());
        return 1;
      });
      vi.stubGlobal('clearTimeout', () => undefined);

      frameClock(root()).request();
      expect(places).toEqual(['outside']);
    });
  });
});
