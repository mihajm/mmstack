import {
  computed,
  inject,
  Injectable,
  signal,
  type Signal,
  type WritableSignal,
} from '@angular/core';
import { ActivatedRoute } from '@angular/router';

const NEVER = signal(false).asReadonly();

/**
 * @internal
 * One per {@link TransitionRouterOutlet}: whether each of its views is held back. Keyed by the
 * view's route, because the page on screen and the staged one share the outlet's injector.
 */
@Injectable()
export class HeldBackViews {
  private readonly facts = new WeakMap<ActivatedRoute, Signal<boolean>>();
  /** The fact of the view this outlet itself lives in. */
  private readonly outer = inject(HeldBackViews, {
    skipSelf: true,
    optional: true,
  })?.of(inject(ActivatedRoute));

  add(route: ActivatedRoute, heldBack: boolean): WritableSignal<boolean> {
    const own = signal(heldBack);
    const outer = this.outer;
    this.facts.set(route, outer ? computed(() => own() || outer()) : own);
    return own;
  }

  /** Walks up, so a page behind a plain `router-outlet` finds the staged page around it. */
  of(route: ActivatedRoute): Signal<boolean> {
    for (let r: ActivatedRoute | null = route; r; r = r.parent) {
      const fact = this.facts.get(r);
      if (fact) return fact;
    }
    return NEVER;
  }
}

/**
 * Whether a {@link TransitionRouterOutlet} is keeping this view hidden behind the page it still
 * shows.
 *
 * `true` from the moment the view is created until the outlet swaps it in, and for everything
 * inside such a view, nested outlets included. `false` for a view that was never held: a first
 * load, an `immediateTransition` route, a view that is attached again, and wherever there is no
 * transition outlet. The page on screen reads `false` all the way through.
 *
 * Call it in the injection context of the routed component or of anything rendered inside it.
 *
 * @example
 * ```ts
 * private readonly heldBack = injectHeldBack();
 *
 * constructor() {
 *   effect(() => {
 *     if (!this.heldBack()) this.tour.start();
 *   });
 * }
 * ```
 */
export function injectHeldBack(): Signal<boolean> {
  return (
    inject(HeldBackViews, { optional: true })?.of(inject(ActivatedRoute)) ??
    NEVER
  );
}
