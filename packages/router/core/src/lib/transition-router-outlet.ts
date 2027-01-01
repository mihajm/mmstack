import {
  afterNextRender,
  type AfterRenderRef,
  booleanAttribute,
  type ComponentRef,
  computed,
  DestroyRef,
  Directive,
  effect,
  type EmbeddedViewRef,
  EnvironmentInjector,
  inject,
  Injector,
  input,
  isDevMode,
  output,
  type OutputEmitterRef,
  untracked,
  ViewContainerRef,
  type WritableSignal,
} from '@angular/core';
import { type ActivatedRoute, RouterOutlet } from '@angular/router';
import {
  type ForwardingTransitionScope,
  getTransitionScope,
  injectTransitionScope,
  provideForwardingTransitionScope,
  type ResourceLike,
} from '@mmstack/primitives';
import { HeldBackViews } from './held-back';
import { HeldRouteInjectors } from './held-route-injectors';
import {
  heldInjectorDestroyedWarning,
  warnIfAutoCleanupNotHoldAware,
} from './transition-route-reuse-strategy';
import { RouterViewTransitions } from './view-transition';
import { VisualCommitCoordinator } from './visual-commit';

/**
 * How one outlet's swap ended.
 *
 * - `committed` — a held view was swapped out and the incoming view became visible.
 * - `immediate` — the outlet activated without holding (nothing to hold, `immediateTransition`,
 *   or a `RouteReuseStrategy` re-attach) and the view has rendered.
 * - `superseded` — an armed hold was re-targeted or dropped before it could commit; the outlet
 *   re-arms under the navigation that interrupted it.
 * - `outlet-destroyed` — the outlet was destroyed while still holding a view.
 */
export type SwapCommitEvent = {
  outcome: 'committed' | 'immediate' | 'superseded' | 'outlet-destroyed';
};

/**
 * A `RouterOutlet` that turns navigation into a transition: the current route's view
 * stays mounted and visible while the incoming route mounts hidden and its resources
 * settle, then swaps in one frame — instead of flashing to a loading state. Drop-in for
 * `<router-outlet>`.
 *
 * The base `RouterOutlet` bookkeeping stays fully intact — `isActivated` /
 * `activatedRoute` reflect the live route, so `CanDeactivate` guards, `withComponentInputBinding()`
 * and custom `RouteReuseStrategy` all work normally. The outgoing view is held on screen
 * until the swap commits; `deactivateEvents` fires when it is finally destroyed.
 *
 * An interrupting navigation mid-hold re-targets the hold: the stable view stays visible
 * until the interrupting route settles.
 *
 * Set `data: { immediateTransition: true }` on a route to skip holding for it.
 *
 * With `withExperimentalAutoCleanupInjectors()`, add {@link provideTransitionRouteReuseStrategy} so the
 * injector of a held route stays alive until the swap; the router destroys it on its next
 * cleanup pass. Without it, the outlet swaps early when the router destroys that injector.
 *
 * Provides a forwarding transition scope: per navigation it re-points at the incoming
 * route's own scope when the route opts in (via `provideRouteData`/`provideTransitionScope()`),
 * giving per-view isolation. Routes that don't opt in share the outlet's own scope, where the
 * swap ignores the snapshotted outgoing refs.
 *
 * ## What a staged view may do
 *
 * While it is staged, the incoming view is constructed, rendered and running — it is simply
 * hidden (`display: none` plus `inert`). Anything it does to its own subtree is invisible until
 * the swap, which is the point. Anything it does to the page *outside* its subtree is not, and
 * lands while the user is still looking at the previous route:
 *
 * - opening overlays, dialogs, portals, toasts or anything else appended to the body
 * - setting body/`:root` classes, CSS variables or scroll position
 * - writing `document.title` directly
 *
 * Titles are the one case handled for you: register them through the title store
 * ({@link createTitle}), which buffers registrations and applies them on the visual commit.
 * For the rest, defer the effect until the view is actually visible — read
 * {@link injectVisualCommit}, or move the work into the swapped-in view's own subtree.
 */
@Directive({
  selector: 'mm-transition-outlet',
  providers: [provideForwardingTransitionScope(), HeldBackViews],
})
export class TransitionRouterOutlet extends RouterOutlet {
  private readonly forwarder =
    injectTransitionScope() as ForwardingTransitionScope;
  private readonly transitionScope = this.forwarder;
  private readonly container = inject(ViewContainerRef);
  private readonly outletInjector = inject(Injector);
  private readonly parentOutlet = inject(TransitionRouterOutlet, {
    skipSelf: true,
    optional: true,
  });
  /** Scope inherited from the outlet's env injector — distinguishes "route opted in". */
  private readonly inheritedScope = getTransitionScope(
    inject(EnvironmentInjector),
  );

  private readonly routerViewTransitions = inject(RouterViewTransitions);
  private readonly visualCommit = inject(VisualCommitCoordinator);
  private readonly heldInjectors = inject(HeldRouteInjectors);
  private readonly heldBackViews = inject(HeldBackViews, { self: true });
  private readonly warnHeldInjectorDestroyed = isDevMode()
    ? heldInjectorDestroyedWarning()
    : null;

  /**
   * Fires once per swap this outlet performs, saying how it ended. `committed` and `immediate`
   * fire after the view is actually on screen, which under a hold is well after `NavigationEnd`.
   *
   * For the navigation-wide answer across several (or nested) outlets, read
   * {@link injectVisualCommit} instead.
   */
  readonly swapCommit: OutputEmitterRef<SwapCommitEvent> =
    output<SwapCommitEvent>();

  /**
   * Wrap the swap in the View Transitions API (`document.startViewTransition`) for an
   * animated cross-fade. Feature-detected; unsupported browsers fall back to an instant swap.
   *
   * Tri-state: **unset** → follow the app's router-view-transitions setting (on when
   * `withViewTransitions(mmRouterViewTransitions())` is wired, off otherwise);
   * **`true`** → always animate; **`false`** → never animate.
   *
   * Pass a function to decide per swap: it is called when the swap happens, not when the
   * navigation starts, and returning `false` swaps without a transition.
   */
  readonly viewTransition = input(undefined, {
    transform: (v: boolean | string | (() => boolean) | undefined) =>
      v === undefined || typeof v === 'function' ? v : booleanAttribute(v),
  });

  /** Captured outgoing view, kept visible until the incoming view settles. */
  private held: ComponentRef<unknown> | null = null;
  private releaseHeldGuard: (() => void) | null = null;
  private hiddenIncoming: HTMLElement[] | null = null;
  private incomingHeldBack: WritableSignal<boolean> | null = null;
  private currentEnv: EnvironmentInjector | null = null;
  /** The env each live view was activated with, so a re-attached view brings its own back. */
  private readonly envOf = new WeakMap<object, EnvironmentInjector>();
  private sawPending = false;
  private armed = false;
  private pendingImmediate: AfterRenderRef | null = null;

  /** Outgoing view's resources, snapshotted so the swap ignores them. */
  private outgoingRefs = new Set<ResourceLike>();

  /** In-flight state of the incoming view only. */
  private readonly incomingPending = computed(() => {
    for (const ref of this.transitionScope.resources()) {
      if (this.outgoingRefs.has(ref)) continue;
      const s = ref.status();
      if (s === 'loading' || s === 'reloading') return true;
    }
    return false;
  });

  constructor() {
    super();
    if (isDevMode()) warnIfAutoCleanupNotHoldAware();
    effect(() => {
      const pending = this.incomingPending();
      untracked(() => {
        if (!this.armed) return;
        if (pending) this.sawPending = true;
        if (this.sawPending && !pending) this.commitSwap();
      });
    });
  }

  override activateWith(route: ActivatedRoute, env: EnvironmentInjector): void {
    const hadHeld = !!this.held;
    this.currentEnv = env;

    // Must run before super.activateWith so incoming resources register into the right scope.
    const routeScope = getTransitionScope(env);
    const usingRouteScope =
      routeScope !== null && routeScope !== this.inheritedScope;
    this.forwarder.setTarget(usingRouteScope ? routeScope : null);

    this.outgoingRefs = usingRouteScope
      ? new Set()
      : new Set(untracked(this.transitionScope.resources));

    const hold =
      hadHeld && route.snapshot.data?.['immediateTransition'] !== true;
    // Before super.activateWith too: the component may read it in its constructor.
    const heldBack = this.heldBackViews.add(route, hold);

    super.activateWith(route, env);
    this.envOf.set(this.component, env);

    if (!hold) {
      this.dropHeld();
      this.resetArm();
      this.armImmediate();
      return;
    }

    this.routerViewTransitions.active?.skipTransition?.();
    this.hiddenIncoming = this.incomingRootNodes();
    this.setHidden(this.hiddenIncoming, true);
    this.incomingHeldBack = heldBack;
    this.arm();
  }

  override deactivate(): void {
    if (!this.isActivated) {
      super.deactivate();
      return;
    }

    if (this.pendingImmediate) {
      this.cancelImmediate();
      this.visualCommit.release(this);
    }

    if (this.held) {
      this.hiddenIncoming = null;
      this.resetArm();
      super.deactivate();
      this.scheduleOrphanCheck(this.held);
      return;
    }

    const env = this.currentEnv;
    this.heldInjectors.hold(
      this,
      this.activatedRoute.snapshot.pathFromRoot.flatMap((s) =>
        s.routeConfig ? [s.routeConfig] : [],
      ),
    );
    const ref = super.detach();
    this.container.insert(ref.hostView);
    this.held = ref;
    this.guardHeldInjector(env, ref);
    this.scheduleOrphanCheck(ref);
  }

  /**
   * Drop the hold if no activation follows the deactivation in the same pass, unless an ancestor
   * outlet is holding the view this outlet lives in: that view stays on screen whole until the
   * ancestor swaps, and destroying it takes this outlet and its held view along.
   */
  private scheduleOrphanCheck(ref: ComponentRef<unknown>): void {
    queueMicrotask(() => {
      if (this.held === ref && !this.armed && !this.insideHeldView()) {
        this.dropHeld();
      }
    });
  }

  private insideHeldView(): boolean {
    const self = this.container.element.nativeElement as Node;
    for (let o = this.parentOutlet; o; o = o.parentOutlet) {
      const held = o.held?.location.nativeElement as Node | undefined;
      if (held?.contains(self)) return true;
    }
    return false;
  }

  override attach(ref: ComponentRef<unknown>, route: ActivatedRoute): void {
    // RouteReuseStrategy re-attachment: stored views reappear without a transition.
    this.dropHeld();
    this.resetArm();
    super.attach(ref, route);
    this.currentEnv = this.envOf.get(ref.instance as object) ?? null;
    this.armImmediate();
  }

  override ngOnDestroy(): void {
    this.swapEpoch++;
    const wasHolding = !!this.held;
    this.armed = false;
    this.cancelImmediate();
    this.dropHeld();
    this.visualCommit.release(this);
    if (wasHolding) this.swapCommit.emit({ outcome: 'outlet-destroyed' });
    super.ngOnDestroy();
  }

  private arm(): void {
    this.armed = true;
    this.visualCommit.arm(this);
    this.sawPending = untracked(this.incomingPending);
    // Fallback for an incoming route that loads nothing.
    afterNextRender(
      () => {
        if (
          this.armed &&
          !this.sawPending &&
          !untracked(this.incomingPending)
        ) {
          this.commitSwap();
        }
      },
      { injector: this.outletInjector },
    );
  }

  private resetArm(): void {
    if (this.armed) this.report('superseded');
    this.armed = false;
    this.sawPending = false;
    this.swapEpoch++;
    this.outgoingRefs.clear();
  }

  /** An activation that never holds still owes the navigation one render before it is visible. */
  private armImmediate(): void {
    this.cancelImmediate();
    this.visualCommit.arm(this);
    this.pendingImmediate = afterNextRender(
      () => {
        this.pendingImmediate = null;
        this.report('immediate');
      },
      { injector: this.outletInjector },
    );
  }

  /** A view replaced before its first render never reached the screen, so it has nothing to report. */
  private cancelImmediate(): void {
    this.pendingImmediate?.destroy();
    this.pendingImmediate = null;
  }

  private report(outcome: SwapCommitEvent['outcome']): void {
    if (outcome === 'committed' || outcome === 'immediate')
      this.visualCommit.settle(this, this.incomingRootNodes()[0] ?? null);
    else this.visualCommit.release(this);
    this.swapCommit.emit({ outcome });
  }

  /** Bumped on re-target/reset so a deferred `startViewTransition` from a superseded swap can't fire. */
  private swapEpoch = 0;

  private commitSwap(): void {
    if (!this.held) return;

    const setting = this.viewTransition();
    const useViewTransition =
      typeof setting === 'function'
        ? setting()
        : (setting ?? this.routerViewTransitions.enabled);

    if (
      useViewTransition &&
      typeof document !== 'undefined' &&
      document.startViewTransition
    ) {
      const epoch = this.swapEpoch;
      document.startViewTransition(() => this.finishSwap(epoch));
    } else {
      this.finishSwap(this.swapEpoch);
    }
  }

  private finishSwap(epoch: number): void {
    if (epoch !== this.swapEpoch) return; // superseded while deferred, and already reported
    this.dropHeld();
    if (this.hiddenIncoming) {
      this.setHidden(this.hiddenIncoming, false);
      this.hiddenIncoming = null;
      this.incomingHeldBack?.set(false);
    }
    this.armed = false; // this arm committed — the reset below must not read it as superseded
    this.resetArm();
    this.report('committed');
  }

  /**
   * Never leave the held view rendering on a destroyed env injector: commit the swap at once, or,
   * when no activation is waiting, drop the held view.
   */
  private guardHeldInjector(
    env: EnvironmentInjector | null,
    ref: ComponentRef<unknown>,
  ): void {
    if (!env) return;
    try {
      const destroyRef = env.get(DestroyRef, null);
      if (!destroyRef) return;
      this.releaseHeldGuard = destroyRef.onDestroy(() => {
        this.releaseHeldGuard = null;
        if (this.held !== ref) return;
        this.warnHeldInjectorDestroyed?.();
        if (this.armed) this.commitSwap();
        else this.dropHeld();
      });
    } catch {
      // injector already destroyed
    }
  }

  private dropHeld(): void {
    this.releaseHeldGuard?.();
    this.releaseHeldGuard = null;
    this.heldInjectors.release(this);
    if (!this.held) return;
    const instance = this.held.instance;
    this.held.destroy();
    this.held = null;
    this.deactivateEvents.emit(instance);
  }

  private incomingRootNodes(): HTMLElement[] {
    const view = this.container.get(this.container.length - 1);
    if (!view) return [];
    return ((view as EmbeddedViewRef<unknown>).rootNodes as Node[]).filter(
      (n): n is HTMLElement =>
        (typeof HTMLElement !== 'undefined' && n instanceof HTMLElement) ||
        (typeof SVGElement !== 'undefined' && n instanceof SVGElement),
    );
  }

  /**
   * `display: none` already removes the staged view from layout and the a11y tree; `inert` is the
   * belt to that pair of braces, covering anything that reaches the subtree by other means
   * (programmatic focus, `find-in-page`, a descendant that overrides the display).
   */
  private setHidden(nodes: HTMLElement[], hidden: boolean): void {
    for (const el of nodes) {
      el.style.display = hidden ? 'none' : '';
      if (hidden) el.setAttribute('inert', '');
      else el.removeAttribute('inert');
    }
  }
}
