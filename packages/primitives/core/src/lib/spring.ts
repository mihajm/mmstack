import {
  computed,
  DestroyRef,
  effect,
  inject,
  Injector,
  isDevMode,
  type Signal,
  signal,
  untracked,
} from '@angular/core';
import { frameClock, type FrameClock } from './frame-clock';
import { isServer } from './platform';
import { createSpringSeat } from './spring-seat';
import {
  applies,
  born,
  isPlace,
  isStrength,
  moves,
  read,
  type SpringAct,
  type SpringReading,
  type SpringState,
  step,
} from './spring-segment';

/** Options for {@link spring}. */
export interface SpringOptions {
  /** How hard the spring pulls toward its target. From 1e-12 to 1e12. */
  readonly stiffness: number | (() => number);
  /**
   * How much the motion is slowed. From 1e-12 to 1e12. Below `2 * Math.sqrt(stiffness)` the spring
   * swings past its target before it settles; from there on up it does not.
   */
  readonly damping: number | (() => number);
  /**
   * The speed under which the spring may come to rest, in the value's unit per second. Fixed for the
   * spring's life. Defaults to 0.01.
   */
  readonly restSpeed?: number;
  /**
   * The distance to the target under which the spring may come to rest, in the value's unit. Fixed
   * for the spring's life. Defaults to 0.01.
   */
  readonly restDelta?: number;
  /** The clock the spring moves with. Defaults to the application's own, {@link frameClock}. */
  readonly clock?: FrameClock;
  /** Required when calling outside an injection context. Its scope owns the spring. */
  readonly injector?: Injector;
}

/** A number that moves to its target the way a spring would. */
export interface SpringSignal extends Signal<number> {
  /** How fast the value moves, in its unit per second. 0 at rest and while held. */
  readonly velocity: Signal<number>;
  /** Whether the spring stands on its target. False while held. */
  readonly atRest: Signal<boolean>;
  /**
   * Puts the value at `x` and keeps it there until `release`. Call it again to move the value. A
   * target that changes meanwhile is remembered.
   */
  hold(x: number): void;
  /**
   * Lets go of a held value: the spring moves to its latest target, starting with `velocity` (0 by
   * default), in the value's unit per second. Does nothing when the value is not held.
   */
  release(velocity?: number): void;
}

/** What the spring's functions answered at one time. */
interface Given {
  readonly target: number;
  readonly stiffness: number;
  readonly damping: number;
}

type HandAct = Extract<SpringAct, { readonly kind: 'hold' | 'release' }>;

const sameNumbers = (a: Given, b: Given) =>
  Object.is(a.stiffness, b.stiffness) && Object.is(a.damping, b.damping);

const sameGiven = (a: Given, b: Given) =>
  Object.is(a.target, b.target) && sameNumbers(a, b);

const toFunction = (option: number | (() => number)) =>
  typeof option === 'function' ? option : () => option;

/**
 * A number that moves to `target` the way a spring would. A target that changes on the way keeps the
 * speed the value has, so the motion bends and never starts over.
 *
 * It starts at rest on its first target. `hold` takes the value over, for example while a pointer
 * drags it, and `release` lets it go with the pointer's speed.
 *
 * The value is worked out from the time of the frame it is read in, not added up frame by frame, so
 * it is the same at any frame rate and after any gap. Frames are asked for only while the spring
 * moves, whether or not it is read.
 *
 * A target, a held value or a velocity that is not finite or is above 1e12 in size is refused, as
 * are stiffness, damping and thresholds outside 1e-12 to 1e12: the spring goes on with what it had
 * and warns once in dev mode. It never throws for a number.
 *
 * On the server the spring reads its target and asks for no frame. Once its injection scope is
 * destroyed it does the same, and ignores `hold` and `release`.
 *
 * @param target Where the value goes, in any unit.
 * @param options The spring's two numbers, when it counts as at rest, a clock and an injector.
 * @returns A signal of the value, with its velocity, whether it rests, and `hold` / `release`.
 *
 * @example
 * ```ts
 * const open = signal(false);
 * const x = spring(() => (open() ? 240 : 0), { stiffness: 170, damping: 26 });
 *
 * // drag it, then let it fly on to whichever side it belongs
 * x.hold(120);
 * open.set(true);
 * x.release(800);
 * ```
 */
export function spring(
  target: () => number,
  options: SpringOptions,
): SpringSignal {
  const injector = options.injector ?? inject(Injector);
  const clock = options.clock ?? frameClock(injector);
  const server = isServer(injector);
  const stiffness = toFunction(options.stiffness);
  const damping = toFunction(options.damping);
  const restSpeed = options.restSpeed ?? 0.01;
  const restDelta = options.restDelta ?? 0.01;

  const ask = (): Given => ({
    target: target(),
    stiffness: stiffness(),
    damping: damping(),
  });

  // Undefined before the birth, after the destroy, and on the server while no hand holds it.
  const state = signal<SpringState | undefined>(undefined);
  let birth = 0;
  let given: Given;
  let seen: Given;
  let warned = false;
  let destroyed = false;

  const seconds = (at: number) => (at - birth) / 1000;

  const warn = (what: string) => {
    if (warned) return;
    warned = true;
    if (isDevMode())
      console.warn(
        `[@mmstack/primitives] spring: ${what} is out of range and was refused. The spring goes on with what it had, and will not warn again.`,
      );
  };

  const make = (first: Given) => {
    given = seen = first;
    birth = clock.now();
    const next = born({
      ...first,
      x: first.target,
      t: 0,
      restSpeed,
      restDelta,
    });
    state.set(next);
    if (next.told) warn(refusedAtBirth({ ...first, restSpeed, restDelta }));
  };

  const tell = (act: SpringAct, at: number) => {
    const before = state();
    if (!before) return;
    const next = step(before, { ...act, t: seconds(at) }).state;
    state.set(next);
    if (next.told) warn(describe(act));
  };

  /** The target first: with a wide rest box the order can decide between a move and a rest. */
  const give = (next: Given, at: number) => {
    const before = given;
    given = next;
    if (!Object.is(before.target, next.target))
      tell({ kind: 'target', y: next.target }, at);
    if (!sameNumbers(before, next))
      tell(
        {
          kind: 'params',
          stiffness: next.stiffness,
          damping: next.damping,
        },
        at,
      );
  };

  const seat = createSpringSeat(clock, {
    take: (at) => untracked(() => give(seen, at)),
    frame: () => untracked(askWhileMoving),
  });

  const askWhileMoving = () => {
    const now = state();
    // The stored mode still says `moving` after the rest instant.
    if (now && moves(now, seconds(seat.readAt()))) seat.ask();
    else seat.drop();
  };

  const call = (act: HandAct) =>
    untracked(() => {
      if (destroyed) return;

      const before = state();
      if (!applies(before, act)) {
        if (before) tell(act, seat.readAt());
        else if (act.kind === 'hold') warn(describe(act));
        return;
      }

      if (!before) make(ask());
      // A target set in the same handler is the one to fly to, and the effect has not run yet.
      else if (act.kind === 'release') seen = ask();

      const at = seat.call(clock.touch(), act.kind);
      if (act.kind === 'release') give(seen, at);
      tell(act, at);

      if (server && act.kind === 'release') state.set(undefined);
      else askWhileMoving();
    });

  if (!server)
    effect(
      () => {
        const next = ask();
        untracked(() => {
          const now = state();
          if (!now) return make(next);
          seen = next;
          if (sameGiven(next, given)) return;
          if (now.segment.mode === 'held') give(next, seat.readAt());
          else seat.changed();
        });
      },
      { injector },
    );

  injector.get(DestroyRef).onDestroy(() => {
    destroyed = true;
    seat.destroy();
    state.set(undefined);
  });

  const reading = computed(
    (): Pick<SpringReading, 'value' | 'velocity' | 'atRest'> => {
      const now = state();
      if (now) return read(now, seconds(seat.readAt()));
      const live = target();
      return { value: isPlace(live) ? live : 0, velocity: 0, atRest: true };
    },
  );

  return Object.assign(
    computed(() => reading().value),
    {
      velocity: computed(() => reading().velocity),
      atRest: computed(() => reading().atRest),
      hold: (x: number) => call({ kind: 'hold', x }),
      release: (velocity = 0) => call({ kind: 'release', v: velocity }),
    },
  );
}

function refusedAtBirth({
  target,
  ...strengths
}: Given & { restSpeed: number; restDelta: number }): string {
  return [
    ...(isPlace(target) ? [] : [`target ${target}`]),
    ...Object.entries(strengths)
      .filter(([, n]) => !isStrength(n))
      .map(([name, n]) => `${name} ${n}`),
  ].join(', ');
}

function describe(act: SpringAct): string {
  switch (act.kind) {
    case 'target':
      return `target ${act.y}`;
    case 'params':
      return `stiffness ${act.stiffness}, damping ${act.damping}`;
    case 'hold':
      return `hold(${act.x})`;
    case 'release':
      return `the velocity of release(${act.v})`;
    case 'tick':
      return 'tick';
  }
}
