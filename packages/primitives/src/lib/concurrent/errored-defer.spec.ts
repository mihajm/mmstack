import {
  Component,
  computed,
  ErrorHandler,
  type ErrorDetails,
  inject,
  Injectable,
  signal,
  type Type,
  VERSION,
  viewChild,
} from '@angular/core';
import { DeferBlockBehavior } from '@angular/core/testing';
import { render } from '@testing-library/angular';
import { MmErrored } from './errored';

class RecordingErrorHandler extends ErrorHandler {
  readonly viewErrors: { error: Error; details: ErrorDetails }[] = [];
  readonly handled: unknown[] = [];
  override handleError(error: unknown): void {
    this.handled.push(error);
  }
  override onViewError(error: Error, details: ErrorDetails): void {
    this.viewErrors.push({ error, details });
  }
}

@Injectable()
class Knobs {
  readonly load = signal(false);
  readonly ctorThrows = signal(false);
  readonly bad = signal(false);
  readonly instances: object[] = [];
}

/** Throws from its constructor while `ctorThrows`, and from a binding while `bad`. */
@Component({
  selector: 'ed-late',
  template: `<span class="late">{{ guarded() }}</span>`,
})
class Late {
  private readonly knobs = inject(Knobs);
  protected readonly guarded = computed(() => {
    if (this.knobs.bad()) throw new Error('late-bad');
    return 'late-ok';
  });
  constructor() {
    if (this.knobs.ctorThrows()) throw new Error('late-ctor');
    this.knobs.instances.push(this);
  }
}

@Component({
  selector: 'ed-host',
  imports: [MmErrored, Late],
  template: `
    <ng-template [mmErrored]="fb">
      <div class="content">
        <input class="field" />
        @defer (when knobs.load()) {
          <ed-late />
        } @placeholder {
          <span class="ph">placeholder</span>
        }
      </div>
    </ng-template>
    <ng-template #fb let-error let-retry="retry">
      <p class="fb">{{ error.message }}</p>
      <button class="retry" (click)="retry()">retry</button>
      <button class="rebuild" (click)="retry({ rebuild: true })">
        rebuild
      </button>
    </ng-template>
  `,
})
class Host {
  protected readonly knobs = inject(Knobs);
  readonly boundary = viewChild.required(MmErrored);
}

@Component({
  selector: 'ed-boundary-host',
  imports: [Late],
  template: `
    @boundary {
      @defer (when knobs.load()) {
        <ed-late />
      }
    } @error {
      <span class="caught">caught</span>
    }
  `,
})
class BoundaryHost {
  protected readonly knobs = inject(Knobs);
}

@Component({
  selector: 'ed-bare-host',
  imports: [Late],
  template: `
    @defer (when knobs.load()) {
      <ed-late />
    }
  `,
})
class BareHost {
  protected readonly knobs = inject(Knobs);
}

const flushWith = async (detect: () => void) => {
  for (let i = 0; i < 5; i++) {
    detect();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r));
  }
  detect();
};

async function setup<T>(host: Type<T>, rethrow = true, knobs = new Knobs()) {
  const { fixture, container } = await render(host, {
    // the library's default is manual; an app's blocks follow their triggers
    deferBlockBehavior: DeferBlockBehavior.Playthrough,
    configureTestBed: (testBed) =>
      testBed.configureTestingModule({ rethrowApplicationErrors: rethrow }),
    providers: [
      { provide: Knobs, useValue: knobs },
      { provide: ErrorHandler, useClass: RecordingErrorHandler },
    ],
  });
  const handler = fixture.debugElement.injector.get(
    ErrorHandler,
  ) as RecordingErrorHandler;
  const settle = () => flushWith(() => fixture.detectChanges());
  await settle();
  return { fixture, container, handler, knobs, settle };
}

const isShown = (el: Element | null): boolean =>
  el !== null && (el as HTMLElement).style.display !== 'none';

const click = (container: Element, selector: string) =>
  (container.querySelector(selector) as HTMLButtonElement).click();

// Angular 22.3.2 sends a throw while a `@defer` block renders its loaded content to the view
// error handler; before it the throw left through the load promise.
const [major, minor, patch] = VERSION.full.split('.').map(Number);
const deferRenderIsCaught =
  major > 22 || (major === 22 && (minor > 3 || (minor === 3 && patch >= 2)));

describe('*mmErrored: @defer inside the content', () => {
  it('control: the deferred content renders when its trigger fires, with no fault', async () => {
    const { container, handler, knobs, settle } = await setup(Host);
    expect(container.querySelector('.ph')).not.toBeNull();

    knobs.load.set(true);
    await settle();

    expect(container.querySelector('.late')?.textContent).toBe('late-ok');
    expect(container.querySelector('.ph')).toBeNull();
    expect(container.querySelector('.fb')).toBeNull();
    expect(handler.viewErrors).toEqual([]);
    expect(handler.handled).toEqual([]);
  });

  it('a binding of rendered deferred content throws: caught as any update-pass throw, retry keeps the instance', async () => {
    const { container, handler, knobs, settle } = await setup(Host);
    knobs.load.set(true);
    await settle();
    const instance = knobs.instances[0];

    knobs.bad.set(true);
    await settle();

    expect(handler.viewErrors.map((r) => r.error.message)).toEqual([
      'late-bad',
    ]);
    expect(container.querySelector('.fb')?.textContent).toBe('late-bad');
    expect(isShown(container.querySelector('.content'))).toBe(false);

    knobs.bad.set(false);
    click(container, '.retry');
    await settle();

    expect(container.querySelector('.fb')).toBeNull();
    expect(container.querySelector('.late')?.textContent).toBe('late-ok');
    expect(knobs.instances).toEqual([instance]);
  });

  it.runIf(deferRenderIsCaught)(
    'the deferred content throws while it is built after the load: caught and reported once, the content is kept and hidden',
    async () => {
      const { container, handler, knobs, settle } = await setup(Host);
      const content = container.querySelector('.content');
      (container.querySelector('.field') as HTMLInputElement).value = 'typed';

      knobs.ctorThrows.set(true);
      knobs.load.set(true);
      await settle();

      expect(handler.viewErrors.map((r) => r.error.message)).toEqual([
        'late-ctor',
      ]);
      expect(handler.viewErrors[0].details.boundary?.type).toBe(Host);
      expect(handler.handled).toEqual([]);
      expect(container.querySelector('.fb')?.textContent).toBe('late-ctor');
      expect(container.querySelector('.content')).toBe(content);
      expect(isShown(content)).toBe(false);
    },
  );

  it.runIf(deferRenderIsCaught)(
    'a retry after that fault keeps the content and leaves the block empty: the block took its new state before the throw',
    async () => {
      const { container, handler, knobs, settle } = await setup(Host);
      const content = container.querySelector('.content');
      (container.querySelector('.field') as HTMLInputElement).value = 'typed';
      knobs.ctorThrows.set(true);
      knobs.load.set(true);
      await settle();

      knobs.ctorThrows.set(false);
      click(container, '.retry');
      await settle();

      expect(container.querySelector('.fb')).toBeNull();
      expect(container.querySelector('.content')).toBe(content);
      expect(isShown(content)).toBe(true);
      expect(
        (container.querySelector('.field') as HTMLInputElement).value,
      ).toBe('typed');
      expect(container.querySelector('.late')).toBeNull();
      expect(container.querySelector('.ph')).toBeNull();
      expect(knobs.instances).toEqual([]);
      expect(handler.viewErrors.length).toBe(1);
    },
  );

  it.runIf(deferRenderIsCaught)(
    'a rebuild after that fault renders the deferred content',
    async () => {
      const { container, handler, knobs, settle } = await setup(Host);
      const content = container.querySelector('.content');
      knobs.ctorThrows.set(true);
      knobs.load.set(true);
      await settle();

      knobs.ctorThrows.set(false);
      click(container, '.rebuild');
      await settle();

      expect(container.querySelector('.fb')).toBeNull();
      expect(container.querySelector('.content')).not.toBe(content);
      expect(container.querySelector('.late')?.textContent).toBe('late-ok');
      expect(knobs.instances.length).toBe(1);
      expect(handler.viewErrors.length).toBe(1);
    },
  );

  it.runIf(deferRenderIsCaught)(
    'a rebuild before the fix lands on the fallback again, and a later rebuild recovers',
    async () => {
      const { container, handler, knobs, settle } = await setup(Host);
      knobs.ctorThrows.set(true);
      knobs.load.set(true);
      await settle();

      click(container, '.rebuild');
      await settle();

      expect(container.querySelector('.fb')?.textContent).toBe('late-ctor');
      expect(container.querySelector('.late')).toBeNull();
      expect(handler.viewErrors.length).toBe(2);
      expect(handler.handled).toEqual([]);

      knobs.ctorThrows.set(false);
      click(container, '.rebuild');
      await settle();

      expect(container.querySelector('.fb')).toBeNull();
      expect(container.querySelector('.late')?.textContent).toBe('late-ok');
      expect(knobs.instances.length).toBe(1);
    },
  );

  it.runIf(deferRenderIsCaught)(
    "Angular's @boundary catches the same throw",
    async () => {
      const { container, handler, knobs, settle } = await setup(BoundaryHost);

      knobs.ctorThrows.set(true);
      knobs.load.set(true);
      await settle();

      expect(container.querySelector('.caught')).not.toBeNull();
      expect(handler.viewErrors.map((r) => r.error.message)).toEqual([
        'late-ctor',
      ]);
      expect(handler.handled).toEqual([]);
    },
  );

  it('with no boundary above, the throw goes to the ErrorHandler as an uncaught error', async () => {
    const { container, handler, knobs, settle } = await setup(BareHost, false);

    knobs.ctorThrows.set(true);
    knobs.load.set(true);
    await settle();

    expect(container.querySelector('.late')).toBeNull();
    expect(handler.viewErrors).toEqual([]);
    expect(handler.handled.map((e) => (e as Error).message)).toEqual([
      'late-ctor',
    ]);
  });
});
