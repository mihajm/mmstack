import { Component } from '@angular/core';
import { CodeExample } from '../../../layout/code-example';
import { DocPage } from '../../../layout/doc-page';
import { DocSection } from '../../../layout/doc-section';

@Component({
  selector: 'docs-primitives-timing',
  imports: [DocPage, DocSection, CodeExample],
  template: `
    <docs-page
      title="Timing and propagation"
      pkg="@mmstack/primitives"
      lead="Shape when a signal's read value updates without changing how you write to it. debounced waits out a burst, throttled rate-limits it, spring moves it to its target, and until turns a signal condition into a promise."
    >
      <docs-section title="debounced and debounce" id="debounce">
        <p>
          A debounced signal holds its read value until
          <code>ms</code> milliseconds after the last write. You still call
          <code>set</code> and <code>update</code> normally. Dependents just see
          the value settle instead of updating on every keystroke.
        </p>
        <p>
          There are two entry points.
          <code>debounced(initial, {{ '{' }} ms {{ '}' }})</code> creates a new
          writable already debounced.
          <code>debounce(sourceSignal, {{ '{' }} ms {{ '}' }})</code> wraps an
          existing signal. Both give you an <code>.original</code> signal for
          the immediate, un-debounced value.
        </p>
        <docs-code [code]="debounce" lang="ts" />
        <p>
          Read <code>query()</code> where you want the delayed value (a search
          request) and <code>query.original()</code> where you want the live one
          (an echo in the input).
        </p>
      </docs-section>

      <docs-section title="throttled and throttle" id="throttle">
        <p>
          Throttling caps propagation to at most one value per <code>ms</code>
          window. Same two-function shape as debounce:
          <code>throttled(initial, {{ '{' }} ms {{ '}' }})</code> creates one,
          <code>throttle(sourceSignal, {{ '{' }} ms {{ '}' }})</code> wraps one,
          and <code>.original</code> is the escape hatch to the immediate value.
        </p>
        <docs-code [code]="throttle" lang="ts" />
        <p>
          The default is trailing-edge only, so the latest write in a window
          lands when the window closes. Pass <code>leading: true</code> to emit
          the first write immediately, and <code>trailing: false</code> to
          suppress the closing fire. There is also a <code>flush()</code> on the
          throttled signal that emits the current value now and clears the open
          window, for a terminal update that should not wait out the cooldown.
        </p>
      </docs-section>

      <docs-section title="armedTimer" id="armed-timer">
        <p>
          <code>armedTimer</code> runs the timer that a derived value asks for.
          You derive which timer must run now, as an identity and a duration (or
          <code>undefined</code> for none), and read back the identity that
          fired last. The one effect that starts and cancels the timer lives
          inside.
        </p>
        <docs-code [code]="armedTimer" lang="ts" />
        <p>
          A new identity cancels the running timer and starts its own. The same
          identity changes nothing, even after it has fired, so give each run
          its own. Compare the result with the identity you are waiting for, as
          above, since a timer can fire just after you stopped asking for it.
        </p>
      </docs-section>

      <docs-section title="spring" id="spring">
        <p>
          <code>spring</code> is a signal that moves a number to a target the
          way a spring would. When the target changes on the way, the value
          keeps the speed it has, so the motion bends toward the new target and
          never starts over.
        </p>
        <docs-code [code]="spring" lang="ts" />
        <p>
          It starts at rest on its first target, so nothing flies in on the
          first paint. <code>stiffness</code> is how hard it pulls and
          <code>damping</code> how much the motion is slowed. A damping below
          <code>2 * Math.sqrt(stiffness)</code> lets the value swing past its
          target before it settles.
        </p>
        <p>
          <code>hold</code> takes the value over while a pointer drags it, and
          <code>release</code> lets it go with the pointer's speed:
        </p>
        <docs-code [code]="springDrag" lang="ts" />
        <p>
          The value is worked out from the time of the frame, not added up frame
          by frame, so it is the same at any frame rate. Frames are asked for
          only while the spring moves. On the server it reads its target.
        </p>
      </docs-section>

      <docs-section title="frameClock" id="frame-clock">
        <p>
          <code>frameClock</code> is the clock the springs move with: the time
          of the latest frame as a signal, with one scheduled frame for everyone
          who asks. Every caller in an application gets the same clock, and it
          stands still while nobody asks.
        </p>
        <docs-code [code]="frameClock" lang="ts" />
        <p>
          <code>onFrame(fn)</code> is an ask that also calls
          <code>fn</code> once in every frame, after <code>now</code> has moved.
          Callbacks run outside Angular's zone, and times are in milliseconds.
        </p>
        <p>
          A frame that moves the clock costs one check of the application, with
          or without zone.js. Angular runs that check after the frame is
          painted, so the page shows each value one frame later. For most motion
          nobody sees that. Where it matters, as for something that follows the
          pointer, check at the end of the frame while the spring moves. It
          stays one check per frame:
        </p>
        <docs-code [code]="frameTick" lang="ts" />
        <p>
          With zone.js, call <code>zone.run(() =&gt; app.tick())</code> when
          such a check can create components, so that they are created in the
          zone.
        </p>
      </docs-section>

      <docs-section title="until" id="until">
        <p>
          <code>until</code> resolves a promise once a signal value satisfies a
          predicate. It handles type-narrowing predicates, an optional
          <code>timeout</code>, and auto-cancellation when the calling context
          is destroyed.
        </p>
        <docs-code [code]="until" lang="ts" />
        <p>
          A narrowing predicate carries its type through, so the resolved value
          is already the narrowed type with no extra cast. It resolves
          immediately if the current value already passes, and it needs an
          injection context (or an explicit <code>injector</code> option) to run
          its watcher.
        </p>
        <p>
          This primitive is useful for async interop, but primary I find myself
          reaching for it in testing, so that i can await/assert the exact
          signal change moment instead of working with fixture.whenStable &
          similar.
        </p>
      </docs-section>
    </docs-page>
  `,
})
export class TimingDoc {
  protected readonly debounce = `import { debounce, debounced } from '@mmstack/primitives';

// create a new writable, already debounced
const query = debounced('', { ms: 300 });

// or wrap an existing signal
const wrapped = debounce(signal(''), { ms: 300 });

effect(() => search(query()));            // fires 300ms after typing stops
effect(() => echo(query.original()));     // fires immediately`;

  protected readonly throttle = `import { throttle, throttled } from '@mmstack/primitives';

// trailing edge only (default): latest write lands when the window closes
const scroll = throttled(0, { ms: 200 });

// wrap an existing signal instead of creating one
const wrapped = throttle(signal(0), { ms: 200 });

// leading + trailing, lodash-style
const both = throttled(0, { ms: 200, leading: true, trailing: true });`;

  protected readonly armedTimer = `import { armedTimer } from '@mmstack/primitives';

const fired = armedTimer(() =>
  loading() ? { id: attempt(), ms: 400 } : undefined,
);

// true once this attempt has been loading for 400ms
const showSpinner = computed(() => loading() && fired() === attempt());`;

  protected readonly spring = `import { spring } from '@mmstack/primitives';

const open = signal(false);
const x = spring(() => (open() ? 240 : 0), { stiffness: 170, damping: 26 });

x();          // the value now
x.velocity(); // how fast it moves, per second
x.atRest();   // true once it stands on its target`;

  protected readonly springDrag = `x.hold(120); // stays at 120, whatever the target does

open.set(true);
x.release(800); // flies on to 240, starting at 800 per second`;

  protected readonly frameClock = `import { frameClock } from '@mmstack/primitives';

const clock = frameClock();
const start = clock.touch();  // the present; now may have stood still for a while
const stop = clock.request(); // frames, until you call stop()

const seconds = computed(() => Math.max(clock.now() - start, 0) / 1000);`;

  protected readonly frameTick = `const x = spring(target);
const clock = frameClock();
const app = inject(ApplicationRef);

effect((onCleanup) => {
  if (!x.atRest()) onCleanup(clock.onFrame(() => app.tick()));
});`;

  protected readonly until = `import { until } from '@mmstack/primitives';

const event = signal<Event | null>(null);

// narrowing predicate: click is typed MouseEvent
const click = await until(event, (e): e is MouseEvent => e instanceof MouseEvent);

// with a timeout
await until(progress, (p) => p === 100, { timeout: 5_000 });`;
}
