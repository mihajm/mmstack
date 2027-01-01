import { type FrameClock } from './frame-clock';

/** What a seat calls back. Neither is called from inside `ask`, `drop` or `changed`. */
export interface SpringSeatHandlers {
  /** The change that waited is taken: the spring's new segment opens at `at`. */
  take(at: number): void;
  /** A frame, after the waiting change was taken. `at` is the instant the spring is read at. */
  frame(at: number): void;
}

/** One spring's place on a frame clock: the instants it is told and read at, in milliseconds. */
export interface SpringSeat {
  /** The spring asks for frames until it drops the ask. */
  ask(): void;
  drop(): void;
  /** The target or the numbers changed. Waits for the next frame, or for a call if that is first. */
  changed(): void;
  /** A `hold` or a `release` at the present `t`. Answers the instant it takes effect at. */
  call(t: number, hand: 'hold' | 'release'): number;
  /** The instant the spring is read at. Reads the clock's `now`. */
  readAt(): number;
  /** Whether the spring asks, has a change waiting, is under a hand or is ahead of the clock. */
  tracked(): boolean;
  /** Forgets everything and ends the ask. */
  destroy(): void;
}

export function createSpringSeat(
  clock: FrameClock,
  handlers: SpringSeatHandlers,
): SpringSeat {
  let asks = false;
  let waits = false;
  let hand = false;
  // A hand's time is its own. It counts only while it is later than the clock's `now`.
  let own = -Infinity;
  let end: (() => void) | undefined;

  const readAt = () => Math.max(clock.now(), own);

  const take = (at: number) => {
    if (!waits) return;
    waits = false;
    handlers.take(at);
  };

  const frame = () => {
    const at = readAt();
    take(at);
    handlers.frame(at);
    schedule();
  };

  const schedule = () => {
    if (asks || waits) {
      end ??= clock.onFrame(frame);
    } else {
      end?.();
      end = undefined;
    }
  };

  return {
    ask: () => {
      asks = true;
      schedule();
    },
    drop: () => {
      asks = false;
      schedule();
    },
    changed: () => {
      if (!hand) waits = true;
      schedule();
    },
    call: (t, by) => {
      const at = Math.max(t, readAt());
      take(at);
      hand = by === 'hold';
      own = at;
      schedule();
      return at;
    },
    readAt,
    tracked: () => asks || waits || hand || own > clock.now(),
    destroy: () => {
      asks = waits = hand = false;
      own = -Infinity;
      schedule();
    },
  };
}
