import {
  computed,
  effect,
  inject,
  Injector,
  signal,
  type Signal,
  untracked,
} from '@angular/core';
import {
  type DeadlineArm,
  realDeadlineArm,
} from './concurrent/settlement-deadline';
import { isServer } from './platform';

// above this setTimeout overflows and fires at once
const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * The timer that must run now.
 *
 * @template T The type of the timer's identity.
 */
export interface ArmedTimerRequest<T> {
  /** Tells this timer from the one before it. A new identity starts a new timer. */
  readonly id: T;
  /**
   * How long the timer runs, in milliseconds. Read once, when its identity is new. A duration that
   * `setTimeout` cannot hold (negative, not finite, or above 2,147,483,647) never fires.
   */
  readonly ms: number;
}

/**
 * Options for {@link armedTimer}.
 *
 * @template T The type of the timer's identity.
 */
export interface ArmedTimerOptions<T> {
  /** Whether two identities are the same timer. Defaults to `Object.is`. */
  readonly equal?: (a: T, b: T) => boolean;
  /**
   * Starts a timer and returns its cancel. Defaults to `setTimeout`. Share one between several armed
   * timers to fire those with the same duration together, or pass a fake clock in tests. It must
   * call `fire` in a later turn, also for a duration of 0.
   */
  readonly arm?: DeadlineArm;
  /** Required when calling outside an injection context. Its scope owns the timer. */
  readonly injector?: Injector;
}

/**
 * Runs the timer that a derived value asks for, and answers the identity of the timer that fired
 * last (`undefined` until one fires).
 *
 * `armed` says which timer must run now, or `undefined` for none. A new identity cancels the running
 * timer and starts its own; `undefined` cancels; the same identity changes nothing, also when its
 * duration changed or when it has fired already. To run a timer again, give it a new identity.
 *
 * A timer can fire just after `armed` stopped asking for it. That fire is still answered, so compare
 * the result with the identity you are waiting for.
 *
 * The timer is cancelled when the injection scope is destroyed. On the server no timer is started.
 *
 * @template T The type of the timer's identity.
 * @param armed The timer that must run now, usually a `computed`.
 * @param options Identity equality, the scheduler, and an injector.
 * @returns A signal of the identity that fired last.
 *
 * @example
 * ```ts
 * const attempt = signal(0);
 * const loading = signal(true);
 *
 * const fired = armedTimer(() =>
 *   loading() ? { id: attempt(), ms: 400 } : undefined,
 * );
 *
 * // true once this attempt has been loading for 400ms
 * const showSpinner = computed(() => loading() && fired() === attempt());
 * ```
 */
export function armedTimer<T>(
  armed: () => ArmedTimerRequest<T> | undefined,
  options?: ArmedTimerOptions<T>,
): Signal<T | undefined> {
  const injector = options?.injector ?? inject(Injector);
  const equal = options?.equal ?? Object.is;
  const arm = options?.arm ?? realDeadlineArm;

  const fired = signal<ArmedTimerRequest<T> | undefined>(undefined, {
    equal: sameTimer(equal),
  });
  const answer = computed(() => fired()?.id);

  if (isServer(injector)) return answer;

  const request = computed(armed, { equal: sameTimer(equal) });

  effect(
    (onCleanup) => {
      const timer = request();
      if (!timer || !(timer.ms >= 0 && timer.ms <= MAX_TIMEOUT_MS)) return;
      onCleanup(untracked(() => arm(() => fired.set(timer), timer.ms)));
    },
    { injector },
  );

  return answer;
}

function sameTimer<T>(equal: (a: T, b: T) => boolean) {
  return (
    a: ArmedTimerRequest<T> | undefined,
    b: ArmedTimerRequest<T> | undefined,
  ) => a === b || (!!a && !!b && equal(a.id, b.id));
}
