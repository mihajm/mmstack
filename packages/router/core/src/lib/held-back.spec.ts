import { provideLocationMocks } from '@angular/common/testing';
import {
  Component,
  computed,
  DestroyRef,
  ElementRef,
  inject,
  type ResourceRef,
  type ResourceStatus,
  type Signal,
  signal,
} from '@angular/core';
import { TestBed } from '@angular/core/testing';
import {
  type ActivatedRouteSnapshot,
  type DetachedRouteHandle,
  provideRouter,
  Router,
  RouteReuseStrategy,
  RouterOutlet,
  type Routes,
} from '@angular/router';
import { registerResource } from '@mmstack/primitives';
import { render } from '@testing-library/angular';
import { injectHeldBack } from './held-back';
import { TransitionRouterOutlet } from './transition-router-outlet';

type View = {
  readonly name: string;
  readonly el: HTMLElement;
  readonly heldBack: Signal<boolean>;
  readonly atCreation: boolean;
  alive: boolean;
};

let views: View[] = [];
let status: Record<string, ReturnType<typeof signal<ResourceStatus>>> = {};

function page(name: string): Signal<boolean> {
  const heldBack = injectHeldBack();
  const view: View = {
    name,
    el: inject(ElementRef).nativeElement,
    heldBack,
    atCreation: heldBack(),
    alive: true,
  };
  views.push(view);
  inject(DestroyRef).onDestroy(() => (view.alive = false));
  const s = status[name];
  if (s)
    registerResource(
      {
        status: s,
        value: signal(undefined),
        isLoading: computed(() => s() === 'loading'),
        hasValue: () => false,
        error: signal(undefined),
        reload: () => true,
        destroy: () => undefined,
      } as unknown as ResourceRef<unknown>,
      { suspends: false },
    );
  return heldBack;
}

const latest = (name: string) => {
  const found = views.filter((v) => v.name === name).at(-1);
  if (!found) throw new Error(`no view ${name}`);
  return found;
};

@Component({ selector: 'inside-a', template: `` })
class InsideA {
  readonly heldBack = page('inside');
}
@Component({ selector: 'page-a', template: `A` })
class PageA {
  readonly heldBack = page('a');
}
@Component({
  selector: 'page-b',
  imports: [InsideA],
  template: `{{ heldBack() ? 'held' : 'shown' }}<inside-a />`,
})
class PageB {
  readonly heldBack = page('b');
}
@Component({ selector: 'page-c', template: `C` })
class PageC {
  readonly heldBack = page('c');
}
@Component({ selector: 'child-one', template: `C1` })
class ChildOne {
  readonly heldBack = page('c1');
}
@Component({ selector: 'child-two', template: `C2` })
class ChildTwo {
  readonly heldBack = page('c2');
}
@Component({
  selector: 'parent-p',
  imports: [TransitionRouterOutlet],
  template: `<mm-transition-outlet />`,
})
class ParentP {
  readonly heldBack = page('p');
}
@Component({
  selector: 'parent-plain',
  imports: [RouterOutlet],
  template: `<router-outlet />`,
})
class ParentPlain {
  readonly heldBack = page('plain');
}
@Component({
  selector: 'held-back-host',
  imports: [TransitionRouterOutlet],
  template: `<mm-transition-outlet [viewTransition]="animate()" />`,
})
class Host {
  readonly heldBack = page('host');
  readonly animate = signal(false);
}
@Component({
  selector: 'plain-host',
  imports: [RouterOutlet],
  template: `<router-outlet />`,
})
class PlainHost {
  readonly animate = signal(false);
}

const children: Routes = [
  { path: 'c1', component: ChildOne },
  { path: 'c2', component: ChildTwo },
];
const routes: Routes = [
  { path: 'a', component: PageA },
  { path: 'b', component: PageB },
  { path: 'c', component: PageC },
  { path: 'now', component: PageC, data: { immediateTransition: true } },
  { path: 'p', component: ParentP, children },
  { path: 'plain', component: ParentPlain, children },
  { path: 'none', children: [] },
];

/** Stores the view of `/a` once it was on screen, and gives it back on the next visit. */
class KeepA implements RouteReuseStrategy {
  private stored: DetachedRouteHandle | null = null;
  shouldDetach(r: ActivatedRouteSnapshot): boolean {
    return r.routeConfig?.path === 'a' && !latest('a').heldBack();
  }
  store(_: ActivatedRouteSnapshot, handle: DetachedRouteHandle | null): void {
    this.stored = handle;
  }
  shouldAttach(r: ActivatedRouteSnapshot): boolean {
    return r.routeConfig?.path === 'a' && this.stored !== null;
  }
  retrieve(r: ActivatedRouteSnapshot): DetachedRouteHandle | null {
    return r.routeConfig?.path === 'a' ? this.stored : null;
  }
  shouldReuseRoute(
    f: ActivatedRouteSnapshot,
    c: ActivatedRouteSnapshot,
  ): boolean {
    return f.routeConfig === c.routeConfig;
  }
}

async function setup(
  loading: string[] = [],
  opts: { reuse?: boolean; host?: typeof Host | typeof PlainHost } = {},
) {
  views = [];
  status = {};
  for (const name of ['a', 'b', 'c', 'p', 'c1', 'c2'])
    status[name] = signal<ResourceStatus>(
      loading.includes(name) ? 'loading' : 'resolved',
    );
  const { fixture, container } = await render(opts.host ?? Host, {
    providers: [
      provideRouter(routes),
      provideLocationMocks(),
      ...(opts.reuse ? [{ provide: RouteReuseStrategy, useClass: KeepA }] : []),
    ],
  });
  const router = TestBed.inject(Router);
  const flush = async () => {
    for (let i = 0; i < 8; i++) {
      fixture.detectChanges();
      await Promise.resolve();
    }
    fixture.detectChanges();
  };
  return {
    fixture,
    container: container as HTMLElement,
    router,
    flush,
    go: async (url: string) => {
      await router.navigateByUrl(url);
      await flush();
    },
    settle: async (name: string) => {
      status[name].set('resolved');
      await flush();
    },
  };
}

const hiddenByAnOutlet = (v: View) => v.el.closest('[inert]') !== null;

describe('injectHeldBack', () => {
  afterEach(
    () =>
      delete (document as { startViewTransition?: unknown })
        .startViewTransition,
  );

  it('is false on a first load, even while it is loading', async () => {
    const s = await setup(['a']);
    await s.go('/a');
    expect(latest('a').atCreation).toBe(false);
    expect(latest('a').heldBack()).toBe(false);
  });

  it('is true from creation until the swap, for the page and what it renders, and re-renders it', async () => {
    const s = await setup(['b']);
    await s.go('/a');
    await s.go('/b');
    expect(latest('b').atCreation).toBe(true);
    expect(latest('b').heldBack()).toBe(true);
    expect(latest('inside').heldBack()).toBe(true);
    expect(s.container.querySelector('page-b')?.textContent).toBe('held');
    expect(latest('a').heldBack()).toBe(false);

    await s.settle('b');
    expect(latest('b').heldBack()).toBe(false);
    expect(latest('inside').heldBack()).toBe(false);
    expect(s.container.querySelector('page-b')?.textContent).toBe('shown');
  });

  it('the outgoing page never reads true', async () => {
    const s = await setup(['b']);
    await s.go('/a');
    const a = latest('a');
    const seen: boolean[] = [];
    const read = () => seen.push(a.heldBack());
    const nav = s.router.navigateByUrl('/b');
    read();
    await nav;
    read();
    await s.flush();
    read();
    await s.settle('b');
    read();
    expect(a.alive).toBe(false);
    expect(seen).toEqual([false, false, false, false]);
  });

  it('a second navigation over a staged page: the first one is destroyed, the second is held', async () => {
    const s = await setup(['b', 'c']);
    await s.go('/a');
    await s.go('/b');
    const b = latest('b');
    await s.go('/c');
    expect(b.alive).toBe(false);
    expect(latest('c').heldBack()).toBe(true);
    expect(latest('a').heldBack()).toBe(false);

    await s.settle('b');
    expect(latest('c').heldBack()).toBe(true);
    await s.settle('c');
    expect(latest('c').heldBack()).toBe(false);
  });

  it('is false for an immediate transition, also over a staged page', async () => {
    const s = await setup(['b', 'c']);
    await s.go('/a');
    await s.go('/b');
    await s.go('/now');
    expect(latest('c').atCreation).toBe(false);
    expect(latest('c').heldBack()).toBe(false);
  });

  it('is false for a view that is attached again after it was held once', async () => {
    const s = await setup(['a', 'c'], { reuse: true });
    await s.go('/b');
    await s.go('/a');
    expect(latest('a').heldBack()).toBe(true);
    await s.settle('a');
    const a = latest('a');
    expect(a.heldBack()).toBe(false);

    await s.go('/b');
    await s.go('/a');
    expect(latest('a')).toBe(a);
    expect(s.container.contains(a.el)).toBe(true);
    expect(a.heldBack()).toBe(false);
  });

  it('is true inside a nested outlet of a staged page until the outer swap', async () => {
    const s = await setup(['p']);
    await s.go('/a');
    await s.go('/p/c1');
    expect(latest('c1').atCreation).toBe(true);
    expect(latest('c1').heldBack()).toBe(true);
    await s.settle('p');
    expect(latest('p').heldBack()).toBe(false);
    expect(latest('c1').heldBack()).toBe(false);
  });

  it('in a nested outlet, a held child stays true after the outer page is on screen', async () => {
    const s = await setup(['p', 'c2']);
    await s.go('/a');
    await s.go('/p/c1');
    await s.go('/p/c2');
    expect(latest('c1').heldBack()).toBe(true);
    expect(latest('c2').heldBack()).toBe(true);

    await s.settle('p');
    expect(latest('c1').heldBack()).toBe(false);
    expect(latest('c2').heldBack()).toBe(true);
    expect(latest('p').heldBack()).toBe(false);

    await s.settle('c2');
    expect(latest('c2').heldBack()).toBe(false);
  });

  it('is true for a page behind a plain router-outlet inside a staged page', async () => {
    const s = await setup(['c1']);
    await s.go('/a');
    await s.go('/plain/c1');
    expect(latest('plain').heldBack()).toBe(true);
    expect(latest('c1').heldBack()).toBe(true);
    await s.settle('c1');
    expect(latest('c1').heldBack()).toBe(false);
  });

  it('with a view transition, stays true until the browser runs the swap', async () => {
    const callbacks: (() => void)[] = [];
    (document as unknown as Record<string, unknown>)['startViewTransition'] = (
      cb: () => void,
    ) => {
      callbacks.push(cb);
      return {};
    };
    const s = await setup(['b']);
    (s.fixture.componentInstance as Host).animate.set(true);
    await s.go('/a');
    await s.go('/b');
    await s.settle('b');
    expect(callbacks).toHaveLength(1);
    expect(latest('b').heldBack()).toBe(true);

    callbacks[0]();
    expect(latest('b').heldBack()).toBe(false);
    expect(latest('b').el.style.display).toBe('');
  });

  it('is constant false beside the outlet and where there is no transition outlet', async () => {
    const s = await setup(['b']);
    await s.go('/a');
    await s.go('/b');
    expect(latest('host').heldBack()).toBe(false);
    TestBed.resetTestingModule();

    const plain = await setup(['b'], { host: PlainHost });
    await plain.go('/a');
    await plain.go('/b');
    expect(latest('b').heldBack()).toBe(false);
  });

  function random(seed: number) {
    let x = seed;
    return (n: number) => {
      x = (Math.imul(x, 1103515245) + 12345) & 0x7fffffff;
      return (x >>> 8) % n;
    };
  }

  it.each(Array.from({ length: 40 }, (_, i) => i + 1))(
    'for every live view, at every step, it equals "an outlet hides my root nodes" (run %i)',
    async (seed) => {
      const next = random(seed);
      const callbacks: (() => void)[] = [];
      (document as unknown as Record<string, unknown>)['startViewTransition'] =
        (cb: () => void) => {
          callbacks.push(cb);
          return {};
        };
      const s = await setup([], { reuse: seed % 2 === 0 });
      (s.fixture.componentInstance as Host).animate.set(seed % 3 === 0);
      const urls = ['/a', '/b', '/c', '/now', '/p', '/p/c1', '/p/c2'];
      urls.push('/plain/c1', '/plain/c2', '/none');
      const names = Object.keys(status);
      const trace: string[] = [];
      let held = 0;
      const check = () => {
        for (const v of views) {
          if (!v.alive) continue;
          if (v.heldBack()) held++;
          expect(v.heldBack(), `${v.name} after ${trace.join(' ')}`).toBe(
            hiddenByAnOutlet(v),
          );
        }
      };
      for (let i = 0; i < 40; i++) {
        const kind = next(5);
        if (kind < 2) {
          const url = urls[next(urls.length)];
          trace.push(url);
          await s.router.navigateByUrl(url);
          // Left before its first render, a held page's plain outlet mounts the next page's child.
          if (url.startsWith('/plain')) await s.flush();
        } else if (kind < 4) {
          const name = names[next(names.length)];
          const to = next(2) ? 'loading' : 'resolved';
          trace.push(`${name}:${to}`);
          status[name].set(to);
        } else {
          trace.push('swap');
          for (const cb of callbacks.splice(0)) cb();
        }
        check();
        if (next(3)) {
          await s.flush();
          check();
        }
      }
      expect(held).toBeGreaterThan(0);
    },
  );
});
