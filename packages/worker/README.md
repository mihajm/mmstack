# @mmstack/worker

> **Experimental.** The API may still change and this package is not yet battle-tested in production. Pin a version and expect some churn.

Split-graph state and compute for Angular. Keep the reactive graph on the main thread for rendering, and hand owned state plus heavy computation to a Web Worker that runs its own graph. The main thread reads live replicas and routes writes; the worker owns the data, derives from it, and answers tasks. State stays in sync automatically over minimal deltas, never full snapshots.

[![License](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/mihajm/mmstack/blob/master/LICENSE)

Built on the store op-log from [`@mmstack/primitives`](https://www.npmjs.com/package/@mmstack/primitives): every change crosses the thread boundary as a small batch of path-level ops, applied in one notification wave on the other side.

## Highlights

- **Main renders, worker computes.** The worker owns stores and derivations and runs off the main thread. The main thread holds a live replica of each owned store (a real, writable signal store), so heavy work makes the UI pending, not frozen.
- **Deltas, not snapshots.** State mirrors as op batches (one `set`/`delete` per changed path). Records are diffed by reference identity; an array is compared by value and travels as one op when it changed. The initial hydration is the only snapshot; everything after is a minimal delta.
- **One owner, provable convergence.** Each store subtree has exactly one owner (the worker). Writes apply optimistically on the main thread and route to that owner, which folds them in, answers each one and relays it to every replica. The main thread and the worker run the same convergent sync the mesh uses, so interleaved writes from several components land on identical state, and an authoritative owner correction wins wherever it meets a concurrent write.
- **Optimistic by default, composable.** A write is visible immediately and its promise resolves once the owner confirms; fork the store if you want honest hide-until-confirmed. And because an owned store is a writable op-log endpoint, `persist` and `@mmstack/mesh`'s `meshSync` attach to it directly: a persisted, meshed, worker-owned graph with no bridge.
- **The resource surface you already know.** `workerResource` runs a function off-main and exposes `value` / `status` / `error` / `isLoading`, so it drops into `latest()` / `use()` and Suspense boundaries with no adapter.
- **Typed from the worker's contract.** `connectWorker<typeof host>()` infers store keys, value types, task signatures, and whether a subtree is writable, all from the worker you wrote.
- **SSR safe.** On the server nothing spawns. Replicas render their default value and resolve once the worker connects in the browser.
- **Resilient.** Lost batches re-hydrate from a fresh snapshot. A worker that fails to start respawns with backoff and re-subscribes. An error inside a running worker is reported, and the worker keeps its state.

## Install

```bash
npm install @mmstack/worker @mmstack/primitives
```

`@mmstack/primitives`, `@angular/core`, and `@angular/common` are peer dependencies.

## The mental model

There are two reactive graphs and a wire between them.

**The worker graph** owns the data. You build it inside a worker entry file with `createWorkerHost`. It can:

1. own `stores` (writable signal stores the worker is the single writer of),
2. `publish` derivations (read-only `computed`s or async `latest()` values recomputed on the worker),
3. expose `tasks` (plain functions the main thread can call).

**The main graph** renders. From a component you `connectWorker` (which spawns the worker) and then:

1. `workerStore(worker, key)` gives a live replica of an owned store (a writable op-log endpoint): read it, `write()` to route a change to the owner (optimistic), and attach `persist`/`meshSync` readers to it,
2. `workerStore(worker, key)` on a published key gives a read-only mirror of a derivation (no `write()`),
3. `workerResource(...)` runs a task and exposes it with the standard resource surface.

Those three capabilities are the "rungs". You can use only the first (run a heavy function off-main) or all three (a subsystem that lives on a worker and syncs to the UI).

## Quick start

Two files. First the worker, which owns a counter, publishes stats derived from it, and exposes a heavy `fib` task.

```ts
// app/demo.worker.ts
import { computed } from '@angular/core';
import { store } from '@mmstack/primitives';
import { createWorkerHost, workerStoreContext } from '@mmstack/worker/host';

export type CounterState = { value: number; history: number[] };
export type Stats = { count: number; sum: number; max: number };

// stores in a worker share ONE context (the worker's equivalent of providedIn: 'root')
const counter = store<CounterState>(
  { value: 0, history: [] },
  workerStoreContext(),
);

const stats = computed<Stats>(() => {
  const h = counter().history;
  return {
    count: h.length,
    sum: h.reduce((a, b) => a + b, 0),
    max: h.length ? Math.max(...h) : 0,
  };
});

const fib = (n: number): number => {
  let a = 0;
  let b = 1;
  for (let i = 0; i < n; i++) [a, b] = [b, a + b];
  return a;
};

const host = createWorkerHost({
  stores: { counter },
  published: { stats },
  tasks: { fib },
});

// the worker's compile-time contract, imported (type-only) by the component below
export type AppWorker = typeof host;
```

Then the component. The `new Worker(new URL(...))` literal lives here in app code so the bundler emits the worker chunk.

```ts
// app/worker-example.ts
import { ChangeDetectionStrategy, Component, signal } from '@angular/core';
import { connectWorker, workerResource, workerStore } from '@mmstack/worker';
import type { AppWorker } from './demo.worker';

@Component({
  selector: 'app-worker-demo',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <p>{{ connected() ? 'connected' : 'connecting…' }}</p>

    <p>counter: {{ counter.value()?.value ?? 0 }}</p>
    <button (click)="add(1)">+1</button>

    @if (stats.hasValue()) {
      <p>count {{ stats.value()?.count }}, sum {{ stats.value()?.sum }}</p>
    }

    <p>fib(35) = {{ fib.isLoading() ? '…' : fib.value() }}</p>
  `,
})
export class WorkerDemo {
  // typed against the worker's contract: keys, value types, and write-ability are inferred
  private readonly worker = connectWorker<AppWorker>(
    () =>
      new Worker(new URL('./demo.worker', import.meta.url), { type: 'module' }),
  );

  readonly connected = this.worker.connected;
  readonly counter = workerStore(this.worker, 'counter'); // CounterState, writable (owned)
  readonly stats = workerStore(this.worker, 'stats'); //     Stats, read-only (published)

  readonly fib = workerResource(() => 35, { worker: this.worker, task: 'fib' });

  add(n: number): void {
    this.counter.write((draft) => {
      const next = (draft.value() ?? 0) + n;
      draft.value.set(next);
      draft.history.set([...(draft.history() ?? []), next]);
    });
  }
}
```

## Entry points

The package ships three entry points so worker code never pulls in main-thread code and the wire types can never drift between the two sides.

| Import                     | Where it runs     | Contains                                                 |
| -------------------------- | ----------------- | -------------------------------------------------------- |
| `@mmstack/worker`          | main thread       | `connectWorker`, `workerStore`, `workerResource`         |
| `@mmstack/worker/host`     | worker entry file | `createWorkerHost`, `workerStoreContext`                 |
| `@mmstack/worker/protocol` | both (types)      | `WorkerPortLike`, `transfer`, wire types, schema helpers |

## The worker side: `createWorkerHost`

`createWorkerHost` is the whole worker runtime. It has no Angular DI (there is none in a worker), only signals and plain functions. Call it once at the top of your worker entry file. By default it serves the worker's own `self` scope, so your code never touches `self` or `postMessage`.

```ts
const host = createWorkerHost({
  stores: { todos, filter }, // writable stores the worker owns
  published: { visible }, // derived signals mirrored read-only
  tasks: { search, index }, // callable functions
});
export type AppWorker = typeof host;
```

`workerStoreContext()` returns the one store context for the worker. Pass it to every `store` / `toStore` you create there so they share proxy identity and cleanup. This is the worker's version of `providedIn: 'root'`, and because the `/host` entry only ever loads in a worker, that single instance is scoped to the thread. Never use it on the main thread.

## Connecting: `connectWorker`

`connectWorker` spawns the worker and performs the handshake. You pass a factory that returns the worker, not the worker itself, which is what makes it SSR safe (the factory is never called on the server) and what puts the bundler-visible `new Worker(new URL(...))` literal in your app code.

```ts
const worker = connectWorker<AppWorker>(
  () =>
    new Worker(new URL('./demo.worker', import.meta.url), { type: 'module' }),
);

worker.connected(); // Signal<boolean>, true after the handshake (and after any restart)
worker.manifest(); //  Signal<{ hostId, stores, published, tasks } | null>
worker.runTask('fib', 35); // Promise<number>, typed from the worker's tasks
worker.restart(); //  drop the connection and start a fresh worker
worker.destroy();
```

The `new Worker(new URL('./x.worker', import.meta.url), { type: 'module' })` form must be written literally. The URL must be a string literal and the second argument must be `import.meta.url`. This is the one shape every modern bundler (the Angular application builder, webpack 5, Vite) recognizes and turns into a separate worker bundle. A computed path silently opts out.

### Manifest typing

Pass the host type as `connectWorker<typeof host>()` and everything downstream is inferred:

```ts
const worker = connectWorker<AppWorker>(spawn);

const todos = workerStore(worker, 'todos'); // Todo[], writable (todos is an owned store)
const visible = workerStore(worker, 'visible'); // read-only, no write() (published)
workerStore(worker, 'nope'); // wrong key: falls back to a loose ref
worker.runTask('search', 'foo'); // typed input and result
worker.runTask('unknown', 1); // compile error: not a task
```

For an untyped connection you can still set the value type by hand: `workerStore<Todo[]>(worker, 'todos')`.

### Server-side rendering

On the server `connectWorker` does not spawn. `connected()` stays `false`, replicas hold their `defaultValue` (or `undefined`), and `runTask` rejects. The subtree renders its "connecting" state and resolves once the worker connects during client hydration.

## `workerResource`: run a function off-main

`workerResource` runs work on a worker and exposes it with the resource surface, so a slow computation makes the UI pending instead of frozen. The first argument reactively derives the input; the run re-fires when that input changes, and the latest run wins.

```ts
const n = signal(40);

const fib = workerResource(() => n(), {
  worker: this.worker,
  task: 'fib',
});

fib.value(); //     Signal<number | undefined>, held through re-runs
fib.status(); //    'idle' | 'loading' | 'reloading' | 'resolved' | 'error' | 'local'
fib.isLoading();
fib.error();
fib.reload(); //    re-run with the current input
fib.abort(); //     cancel the in-flight run; the value is kept, status becomes 'local'
```

Because it satisfies the same shape as a `@mmstack/resource` query, it composes with `latest()` / `use()` and registers into transition scopes:

```ts
const fib = workerResource(() => n(), {
  worker,
  task: 'fib',
  register: 'indicator',
});
// a boundary above now shows aria-busy while fib runs, holding the previous value
```

The task named in `{ worker, task }` is a function you exposed on the host with `createWorkerHost({ tasks })`. It runs on the same worker that owns your stores, so a whole subsystem lives on one thread. There is no `eval`, so nothing changes under a strict CSP.

### Options

- `params`: `(ctx) => Input | undefined | ctx.paused`. Return `undefined` to disable: status becomes `'idle'`, the in-flight run is aborted (its result never lands), and the value resets to `defaultValue`. Return `ctx.paused` (the `PAUSED` symbol) to hold the current value and status.
- `worker` and `task`: the connected worker and the name of the task to run.
- `keepPrevious` (default `true`): hold the previous value through a re-run (`status` becomes `'reloading'`). With `false` a re-run resets the value to `defaultValue` (`undefined` when none is given) and `status` becomes `'loading'`.
- `equal`: a result equality function; an equal result emits no notification.
- `register`: `'indicator'` or `'suspend'` to join a transition scope.

## `workerStore`: a live replica plus routed writes

`workerStore` mirrors a worker-owned store to the main thread. For an owned key the replica is a real `WritableSignalStore` with per-leaf reads; a published key gives a read-only `SignalStore`.

```ts
const todos = workerStore(this.worker, 'todos');

todos.store; //       WritableSignalStore<Todo[]>, read deeply like any store
todos.value(); //     Signal<Todo[] | undefined>, undefined before hydration
todos.status(); //    'loading' until the first snapshot, then 'resolved'
todos.hasValue();
todos.connected; //   the worker connection's liveness
todos.applied(); //   StoreFrontier: owner generation + highest stamp folded in per origin
todos.failedWrites(); // writes made on `store` directly that failed, the newest 64
```

A write made on `todos.store` has no promise, so one that fails is listed in `failedWrites` with its `version`, its `error` and one of three outcomes. `'refused'` means the owner did not take it and `'unsent'` that it could not cross the wire; in both cases the replica goes back to the owner's document. `'unanswered'` means the connection dropped after it was sent and before the owner answered, so the owner may hold it or not.

A leaf set on `todos.store` applies optimistically and routes to the owner, so `persist` and `meshSync` can attach to the store. Use `write()` when you want a promise that resolves once the owner confirms. `workerStore(worker, key, { emit: { added } })` chooses per path how an added container is emitted. Make a collection leafy so that two replicas creating it at once both keep their entries, and keep each entry `'whole'` so it arrives as one atomic `set` (see `DiffOpsOptions` in `@mmstack/primitives`):

```ts
await todos.write((draft) => {
  draft.set([...draft(), { id: 1, text: 'buy milk', done: false }]);
});
```

`write` runs your recipe against the replica right away, diffs it to minimal ops, and ships them to the owner. The owner folds them in and answers; the promise resolves on that answer, and rejects with `WorkerWriteRefusedError` if the owner refuses the write. The value is on screen immediately, and the round trip is honest in the API rather than hidden behind a `set` you cannot read back.

A recipe that throws leaves nothing: its edits are taken back, nothing is sent, and `write` throws what the recipe threw. Edits made on `todos.store` before the call stay. A `write` called inside a recipe joins the outer one, and when it throws only its own edits are taken back, so an outer recipe that catches the error still sends the rest.

Writes made on `todos.store` while the worker is down are held and sent after the next checkpoint. The library puts no limit on how many are held; `todos.heldWrites()` says how many wait, and is `0` while the replica is live. An app that can stay down for long (with `restart: 'manual'`, say) uses it to decide what to do: disable the edit button once too many wait, or stop writing to the store and keep a queue of its own.

A write made inside a transaction is routed as it is made, and an abort routes the undo. With `hold: transactionHold()` (from `@mmstack/primitives`) it is routed when the transaction ends well, and never when it aborts. The promise of a `write()` made inside the transaction then settles with what the transaction sends at its end, and resolves after an abort, as nothing is owed any more; do not await it inside the transaction before that end, it would never settle. If the worker goes down meanwhile, the write goes to the next one. Until the end the write is in neither `heldWrites` nor `failedWrites`: `isHolding(todos.store)` tells of it, and `todos.applied()` reads unknown, so no published result compares equal with what is on screen. `createWorkerHost` takes the same option for transactions on the owned stores inside the worker; its `frontiers` read unknown in the same way.

### Hide until confirmed (opt-in)

Optimistic is the default because it matches how the rest of the stack syncs. When you would rather not show a value until the owner accepts it (say the owner can correct or reject the write), fork the store, write to the fork, and reveal it only when the promise resolves:

```ts
const draft = forkStore(todos.store);
draft.store.status.set('done');
try {
  await todos.write((d) => d.status.set('done'));
  draft.commit(); // accepted: reveal
} catch {
  draft.discard(); // rejected: drop it
}
```

## Published subtrees

A published entry is a derivation the worker computes. The main thread mirrors it read-only. Because it satisfies the resource surface, an in-flight worker computation shows as pending on the main thread while holding the last value:

```ts
// worker
const visible = latest(() => filter(use(query), todos()));
createWorkerHost({ stores: { todos }, published: { visible } });

// main
const visible = workerStore(this.worker, 'visible');
visible.status(); // 'reloading' while the worker recomputes, 'resolved' when it settles
visible.value(); // the last result, held during recompute
```

Register it with `{ register: 'indicator' }` and a boundary above reflects the worker's pending state. A failed computation reaches the replica as status `'error'`, and when the source has an `error` signal (a `latest()` does) `visible.error()` is that error. `write()` on a published subtree is a compile error (and rejects at runtime if you reach past the types).

To tell whether a published result describes the document a client is showing, let the derivation carry the frontier it was computed against and compare it with the replica's own. A `published` entry may be a factory, called once with the host's `frontiers` (one `Signal<StoreFrontier>` per owned store, updated in the same step as the store). A `StoreFrontier` is the owner generation (`instance`, the host id) plus the highest stamp applied per origin. The client compares with `storeFrontierEquals`: equal means the same owner generation and the same applied op set, so the same state; a replica with an unacknowledged own write, or missing an op, reads as not equal until both sides catch up. Frontiers never compare across owner generations: after a disconnect the replica holds no generation until the next checkpoint, and a replacement worker starts a new one. Owned stores emit before any published derivation, so a shipped result never runs ahead of the frontier it carries. A replica counts its own write once it is stamped: inside `write()` at once, a direct `store` write at the next microtask. Compare only with a frontier that came over the replica's own connection. One read over another connection can for a moment be equal while this replica still shows a write whose refusal is on its way.

```ts
// worker
createWorkerHost({
  stores: { room },
  published: {
    problems: ({ frontiers }) =>
      computed(() => ({ items: lint(room()), of: frontiers.room() })),
  },
});

// main
const room = workerStore(this.worker, 'room');
const problems = workerStore(this.worker, 'problems');
const current = computed(() => {
  const p = problems.value();
  return !!p && storeFrontierEquals(p.of, room.applied());
});
```

## Transferables

For large binary payloads, `transfer` moves an `ArrayBuffer` into the worker instead of cloning it (zero copy, detached at the sender). It applies to a task's input, and a task can return a `transfer()`-marked value to move its output back:

```ts
import { transfer } from '@mmstack/worker';

const buffer = new Float64Array(1_000_000).buffer;
workerResource(() => transfer({ buffer }, [buffer]), {
  worker,
  task: 'process',
});
```

## Resilience

- **Lost message.** If a replica sees a version gap it re-subscribes, holds the stale value as `'reloading'`, and re-hydrates from a fresh snapshot.
- **Duplicate message.** Batches are applied by monotonic version, so a duplicate is dropped.
- **A worker that fails to start.** An `error` event before the handshake (a script that does not load, a top-level throw) is a startup failure. With `restart: 'auto'` (the default) the worker respawns with exponential backoff, re-handshakes, and every live replica re-subscribes. Pending tasks reject with `WorkerCrashedError`. Pass `restart: 'manual'` to surface the disconnect instead.
- **An error in a running worker.** After the handshake an uncaught error inside the worker does not restart it: the worker keeps running and keeps its owned state. The error goes to `connectWorker(spawn, { onError })`, or to a dev-mode warning when there is no `onError`. A `messageerror` (a message that could not be read) is reported the same way and never restarts; a lost store message is recovered as above.
- **Restarting on purpose.** When the app decides an error is fatal, `worker.restart()` drops the connection and starts a fresh worker at once, under either `restart` option. Pending tasks reject with `WorkerCrashedError`, the old worker is terminated, and every live replica re-subscribes and re-hydrates from the new worker, whose owned state starts fresh. A call while a respawn is already on its way, or after `destroy()`, does nothing.
- **A worker of another protocol version.** When the two sides do not speak the same version (an old worker script still in a cache, say), the connection ends before any write is sent. The error, a `WorkerCrashedError`, goes to `onError`, or to the console when there is none. Nothing respawns by itself, and `worker.restart()` tries once more. A handler that restarts on every error would respawn for as long as the mismatch lasts.

- **A host that hangs up.** `host.dispose()`, or the handle that `host.connect(port)` returned, tells the client. Its connection ends as above: `connected()` is `false`, what was pending rejects, the `WorkerCrashedError` goes to `onError`, and `worker.restart()` connects again. A client that connects again to a host that lives on is served on its newest connection only; one that connects to a disposed host is told the same again, so a handler that restarts on every error goes on for as long as the host is gone.
- **A value that cannot be sent.** When a store or a derivation on the worker holds one, `host.flush()` throws (an emission of its own is reported as an uncaught error), and each replica of it reads `'error'`. The replica still takes what other clients write. Once the value is replaced, every replica is brought up to date. Other stores are not affected.
- **A checkpoint that cannot be loaded.** The replica reads `'error'`, keeps what it shows and holds its own writes until a checkpoint loads.
- **Your own code that throws.** A watcher or a hook that throws while a message is handled takes nothing from the other replicas or connections. The error is still thrown, after the rest is done.

```ts
const worker = connectWorker<AppWorker>(spawn, {
  onError: (e) => {
    report(e);
    if (isFatal(e)) worker.restart();
  },
});
```

## How it works

The main thread and the worker run the same convergent sync as the mesh (`opSync` from `@mmstack/primitives`) over a `MessageChannel`. Each owned store on the worker runs the owner side; every replica applies incoming envelopes in a single `set` (one notification wave, regardless of how many ops an envelope carries). The first join hydrates from a checkpoint, everything after is a minimal delta, and a version gap re-hydrates.

A write applies optimistically on the writer and routes to the owner, which folds it in, answers the writer and relays the write to every replica. Because it is the same convergent register the mesh uses, interleaved writes from several components land on the same value on every replica. The owner can also correct a value authoritatively, and that correction wins wherever it meets a concurrent write, so a single owner keeps the last word over its subtree without a separate request protocol.

The protocol rides a minimal structural port (`postMessage` / `onmessage`), so a `MessageChannel` pair works in tests and the same envelope stream can later run over other transports.

## Performance

A worker does not make work finish sooner. It makes it finish somewhere other than the thread that paints, so frames keep rendering. The number that matters is main-thread blocking time, not total wall-clock.

`benchmarks/data-grid.mjs` runs a grid workload (filter, then a three-column sort, then a group aggregate) over a range of row counts and reports how long the main thread is blocked three ways: inline, on a worker that receives the rows on every call, and on a worker that owns the rows and answers with just the result. Run it with `node packages/worker/benchmarks/data-grid.mjs`. On one machine, main-thread blocking in milliseconds:

| rows    | inline | worker, ship rows each call | worker owns rows |
| ------- | ------ | --------------------------- | ---------------- |
| 10,000  | 0.7    | 1.9                         | 0.01             |
| 100,000 | 11.7   | 19.9                        | 0.02             |
| 250,000 | 36.3   | 53.2                        | 0.02             |
| 500,000 | 81.9   | 109                         | 0.02             |

Two things fall out of this. First, moving work to a worker is not automatically a win: shipping the whole grid across on every call blocks the main thread more than the inline compute did, because serializing the rows costs more than the work. Second, the win is real once the worker owns the data and only deltas cross, which is exactly what `workerStore` does over the op-log. There the main-thread cost is flat and near zero no matter how large the grid grows, because the rows are hydrated once and never re-sent.

So reach for a worker when the data lives there and the main thread reads a replica, not to run a one-shot function over a large payload you hand it each time. For that second case the serialization usually costs more than it saves.

## Notes and limits

- Store values that cross the wire must be structured-clonable. Class instances, functions, and `opaque()` values do not serialize.
- An array is one unit by default. A rebuilt array with equal contents sends nothing; an edit, a reorder or a length change sends the whole array as one `set`, so the merge of two concurrent writes sees both arrays whole. Pass `emit: { arrays: 'index' }` (to `createWorkerHost` for owner writes, to `workerStore` for replica writes) to send a same-length change per index instead. A length change still travels whole, and per-index ops skip that array merge.
- A single owner per subtree, always. If a subtree needs to move threads, that is a new owner and a re-hydrate, not a protocol feature.
- Store values must be structured-clonable; a dev-mode guard names the offending store if not.
