import {
  DestroyRef,
  inject,
  InjectionToken,
  type Injector,
  NgZone,
  type Signal,
  signal,
  untracked,
} from '@angular/core';
import { isServer } from './platform';

/** The time of the page's frames, shared by everything that moves with them. */
export interface FrameClock {
  /** The time of the latest frame, in milliseconds. Only a frame moves it, and never down. */
  readonly now: Signal<number>;
  /** Asks for frames until the returned function is called. While an ask stands, a frame is scheduled. */
  request(): () => void;
  /**
   * An ask that is also called: `frame` runs once in every frame while the ask stands, after `now`
   * has moved. It is never called from inside the call that adds it, and never after the returned
   * function was called. Callbacks run in the order they were added, outside Angular's zone.
   *
   * A callback added before a spring's own can see the new `now` while that spring has not yet taken
   * a target that changed since the last frame.
   */
  onFrame(frame: () => void): () => void;
  /** The present of the clock's time source, in milliseconds. Moves nothing. */
  touch(): number;
}

/** Where a clock gets its frames and its time from. */
export interface FrameSource {
  /** The present, in milliseconds, on the same time line as the frames. */
  now(): number;
  /** Calls `frame` once, in a later turn, with the time the frame began. Returns its cancel. */
  request(frame: (t: number) => void): () => void;
}

interface Ask {
  readonly frame?: () => void;
}

/** A clock over any source of frames. `destroy` ends every ask, and later ones schedule nothing. */
export function createFrameClock(
  source: FrameSource,
): FrameClock & { destroy(): void } {
  const now = signal(source.now());
  const asks = new Set<Ask>();
  let cancel: (() => void) | undefined;
  let inFrame = false;
  let destroyed = false;

  const schedule = () => {
    if (inFrame) return;
    if (asks.size > 0) {
      cancel ??= source.request(run);
    } else {
      cancel?.();
      cancel = undefined;
    }
  };

  const run = (t: number) => {
    cancel = undefined;
    now.set(Math.max(untracked(now), t));

    const errors: unknown[] = [];
    inFrame = true;
    for (const ask of [...asks]) {
      if (!asks.has(ask)) continue;
      try {
        ask.frame?.();
      } catch (error) {
        errors.push(error);
      }
    }
    inFrame = false;
    schedule();

    if (errors.length === 1) throw errors[0];
    if (errors.length > 1)
      throw new AggregateError(errors, 'Several frame callbacks threw.');
  };

  const stand = (ask: Ask) => {
    if (destroyed) return () => undefined;
    asks.add(ask);
    schedule();
    return () => {
      asks.delete(ask);
      schedule();
    };
  };

  return {
    now: now.asReadonly(),
    request: () => stand({}),
    onFrame: (frame) => stand({ frame }),
    touch: () => source.now(),
    destroy: () => {
      destroyed = true;
      asks.clear();
      schedule();
    },
  };
}

const present = () => performance.now();

function pageFrames(zone: NgZone | null): FrameSource {
  const request = (frame: (t: number) => void) => {
    if (typeof requestAnimationFrame === 'function') {
      const id = requestAnimationFrame(frame);
      return () => cancelAnimationFrame(id);
    }
    const id = setTimeout(() => frame(present()), 16);
    return () => clearTimeout(id);
  };
  return {
    now: present,
    // Inside the zone, every frame would check the whole app.
    request: (frame) =>
      zone ? zone.runOutsideAngular(() => request(frame)) : request(frame),
  };
}

const noFrames: FrameSource = {
  now: present,
  request: () => () => undefined,
};

const FRAME_CLOCK = new InjectionToken<FrameClock>('MMSTACK_FRAME_CLOCK', {
  providedIn: 'root',
  factory: () => {
    const clock = createFrameClock(
      isServer() ? noFrames : pageFrames(inject(NgZone, { optional: true })),
    );
    inject(DestroyRef).onDestroy(clock.destroy);
    return clock;
  },
});

/**
 * The application's frame clock: one signal of the frame time, and one scheduled frame for everyone
 * who asks. Every caller in an application gets the same clock, and it stands still while nobody asks.
 *
 * On the server there are no frames: an ask schedules nothing and `now` stands.
 *
 * @param injector Required when calling outside an injection context.
 *
 * @example
 * ```ts
 * const clock = frameClock();
 * const start = clock.touch(); // `now` may have stood still for a while
 * const stop = clock.request();
 *
 * const seconds = computed(() => Math.max(clock.now() - start, 0) / 1000);
 *
 * inject(DestroyRef).onDestroy(stop);
 * ```
 */
export function frameClock(injector?: Injector): FrameClock {
  return injector ? injector.get(FRAME_CLOCK) : inject(FRAME_CLOCK);
}
