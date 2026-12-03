import { provideLocationMocks } from '@angular/common/testing';
import { httpResource, provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import {
  Component,
  ErrorHandler,
  inject,
  input,
  signal,
  type Provider,
} from '@angular/core';
import { TestBed } from '@angular/core/testing';
import {
  ActivatedRoute,
  provideRouter,
  Router,
  type Routes,
  withErrorBoundaries,
  withRouterResources,
} from '@angular/router';
import {
  MmErrored,
  provideTransitionScope,
  registerResource,
} from '@mmstack/primitives';
import { render } from '@testing-library/angular';
import { TransitionRouterOutlet } from './transition-router-outlet';

// What Angular's route resources (developer preview 22.2) and route error boundaries (developer
// preview 22.3) do under TransitionRouterOutlet. Each test pins what was observed on 22.3.2, so a
// change upstream shows here first. Master only.

class Recording extends ErrorHandler {
  readonly handled: string[] = [];
  override handleError(error: unknown): void {
    this.handled.push(String((error as Error)?.message ?? error));
  }
}

@Component({ selector: 'page-a', template: `A{{ boom() ? fail() : '' }}` })
class PageA {
  static readonly boom = signal(false);
  protected readonly boom = PageA.boom;
  protected fail(): string {
    throw new Error('held view failed');
  }
}

@Component({ selector: 'page-r', template: `R:{{ value() }}` })
class PageR {
  private readonly route = inject(ActivatedRoute);
  protected value(): unknown {
    const res = this.route.resources?.['data'];
    return res?.hasValue() ? res.value() : '...';
  }
}

@Component({ selector: 'page-thrower', template: `T{{ fail() }}` })
class PageThrower {
  readonly data = httpResource<string>(() => '/api/t');
  constructor() {
    registerResource(this.data, { suspends: true });
  }
  protected fail(): string {
    throw new Error('incoming failed');
  }
}

@Component({ selector: 'page-slow', template: `S:{{ data.value() ?? '...' }}` })
class PageSlow {
  readonly data = httpResource<string>(() => '/api/s');
  constructor() {
    registerResource(this.data, { suspends: true });
  }
}

@Component({ selector: 'page-plain-thrower', template: `P{{ fail() }}` })
class PagePlainThrower {
  protected fail(): string {
    throw new Error('plain failed');
  }
}

@Component({ selector: 'inner-thrower', template: `{{ fail() }}` })
class InnerThrower {
  protected fail(): string {
    throw new Error('inner failed');
  }
}

@Component({
  selector: 'page-own-boundary',
  imports: [MmErrored, InnerThrower],
  template: `
    own|
    <inner-thrower *mmErrored="failed" />
    <ng-template #failed
      ><span class="own-fallback">own-fallback</span></ng-template
    >
  `,
})
class PageOwnBoundary {}

@Component({ selector: 'route-error', template: `ERR:{{ error()?.message }}` })
class RouteError {
  readonly error = input<Error>();
}

@Component({
  selector: 'outlet-host',
  imports: [TransitionRouterOutlet],
  template: `<mm-transition-outlet />`,
})
class OutletHost {}

async function setup(routes: Routes, features: 'resources' | 'boundaries') {
  const extra: Provider[] = [{ provide: ErrorHandler, useClass: Recording }];
  const rendered = await render(OutletHost, {
    providers: [
      provideRouter(
        routes,
        features === 'resources'
          ? withRouterResources()
          : withErrorBoundaries(),
      ),
      provideLocationMocks(),
      provideHttpClient(),
      provideHttpClientTesting(),
      ...extra,
    ],
  });
  const fixture = rendered.fixture;
  const flush = async () => {
    for (let i = 0; i < 8; i++) {
      fixture.detectChanges();
      await Promise.resolve();
      await new Promise((r) => setTimeout(r));
    }
  };
  return {
    container: rendered.container,
    flush,
    router: TestBed.inject(Router),
    http: TestBed.inject(HttpTestingController),
    handler: TestBed.inject(ErrorHandler) as Recording,
  };
}

const shown = (el: Element, sel: string) => {
  const found = el.querySelector(sel) as HTMLElement | null;
  return found === null
    ? 'absent'
    : found.style.display === 'none'
      ? 'hidden'
      : 'visible';
};

describe('probe: Angular 22.3 route resources under the transition outlet', () => {
  it('the router itself waits for a route resource: the old view stays and the new component is not created until it loads', async () => {
    const { container, flush, router, http } = await setup(
      [
        { path: 'a', component: PageA },
        {
          path: 'r',
          component: PageR,
          resources: () => ({ data: httpResource<string>(() => '/api/r') }),
        },
      ],
      'resources',
    );
    await router.navigateByUrl('/a');
    await flush();
    void router.navigateByUrl('/r');
    await flush();
    const req = http.expectOne('/api/r');
    expect(shown(container, 'page-a')).toBe('visible');
    expect(shown(container, 'page-r')).toBe('absent');
    req.flush('RR');
    await flush();
    expect(container.textContent?.trim()).toBe('R:RR');
  });

  it('a route resource can be registered into the route transition scope from the resources function, and nothing changes: the router has already waited', async () => {
    let registerThrew: string | null = null;
    const { container, flush, router, http } = await setup(
      [
        { path: 'a', component: PageA },
        {
          path: 'r',
          component: PageR,
          providers: [provideTransitionScope()],
          resources: () => {
            const data = httpResource<string>(() => '/api/r');
            try {
              registerResource(data, { suspends: true });
            } catch (e) {
              registerThrew = String((e as Error).message);
            }
            return { data };
          },
        },
      ],
      'resources',
    );
    await router.navigateByUrl('/a');
    await flush();
    void router.navigateByUrl('/r');
    await flush();
    expect(registerThrew).toBeNull();
    const req = http.expectOne('/api/r');
    expect(shown(container, 'page-a')).toBe('visible');
    expect(shown(container, 'page-r')).toBe('absent');
    req.flush('RR');
    await flush();
    expect(shown(container, 'page-a')).toBe('absent');
    expect(container.textContent?.trim()).toBe('R:RR');
  });
});

describe('probe: Angular 22.3 route error boundaries under the transition outlet', () => {
  afterEach(() => PageA.boom.set(false));

  it('an incoming view that throws while hidden behind the held one: its error component shows at once, the hold is dropped and routing carries on', async () => {
    const { container, flush, router, http, handler } = await setup(
      [
        { path: 'a', component: PageA },
        { path: 't', component: PageThrower, errorComponent: RouteError },
      ],
      'boundaries',
    );
    await router.navigateByUrl('/a');
    await flush();
    void router.navigateByUrl('/t');
    await flush();
    expect(shown(container, 'page-a')).toBe('absent');
    expect(shown(container, 'page-thrower')).toBe('absent');
    expect(shown(container, 'route-error')).toBe('visible');
    expect(container.textContent?.trim()).toBe('ERR:incoming failed');
    expect(handler.handled).toEqual([]);
    expect(http.match('/api/t').map((r) => r.cancelled)).toEqual([true]);
    await router.navigateByUrl('/a');
    await flush();
    expect(container.textContent?.trim()).toBe('A');
  });

  it('an incoming view with nothing pending that throws on its first render: its error component shows and routing carries on', async () => {
    const { container, flush, router, handler } = await setup(
      [
        { path: 'a', component: PageA },
        { path: 'p', component: PagePlainThrower, errorComponent: RouteError },
      ],
      'boundaries',
    );
    await router.navigateByUrl('/a');
    await flush();
    await router.navigateByUrl('/p');
    await flush();
    expect(container.textContent?.trim()).toBe('ERR:plain failed');
    expect(shown(container, 'page-a')).toBe('absent');
    expect(handler.handled).toEqual([]);
    await router.navigateByUrl('/a');
    await flush();
    expect(container.textContent?.trim()).toBe('A');
  });

  // Known gap. The router's handler takes the throwing component for the outlet's active one, so a
  // throw in the held view destroys the incoming view and shows the left route's error component.
  it.fails('the held view throws while the incoming one is still loading: the incoming view survives and shows when it settles', async () => {
    const { container, flush, router, http, handler } = await setup(
      [
        { path: 'a', component: PageA, errorComponent: RouteError },
        { path: 's', component: PageSlow },
      ],
      'boundaries',
    );
    await router.navigateByUrl('/a');
    await flush();
    void router.navigateByUrl('/s');
    await flush();
    expect(shown(container, 'page-a')).toBe('visible');
    expect(shown(container, 'page-slow')).toBe('hidden');
    PageA.boom.set(true);
    await flush();
    expect(handler.handled).toEqual([]);
    const pending = http.match('/api/s');
    expect(pending.map((r) => r.cancelled)).toEqual([false]);
    pending[0]?.flush('SS');
    await flush();
    expect(container.textContent?.trim()).toBe('S:SS');
  });

  it('a routed component with its own *mmErrored on a route with an errorComponent: the nearest boundary catches and reports once', async () => {
    const { container, flush, router, handler } = await setup(
      [
        { path: 'a', component: PageA },
        { path: 'o', component: PageOwnBoundary, errorComponent: RouteError },
      ],
      'boundaries',
    );
    await router.navigateByUrl('/a');
    await flush();
    await router.navigateByUrl('/o');
    await flush();
    expect(shown(container, '.own-fallback')).toBe('visible');
    expect(shown(container, 'route-error')).toBe('absent');
    expect(handler.handled).toEqual(['inner failed']);
  });
});
