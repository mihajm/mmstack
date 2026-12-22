# @mmstack/resource

[![npm version](https://badge.fury.io/js/%40mmstack%2Fresource.svg)](https://www.npmjs.com/package/@mmstack/resource)
[![License](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/mihajm/mmstack/blob/master/packages/resource/LICENSE)

`@mmstack/resource` is a signal-native data-fetching layer for Angular built on top of `httpResource`. It adds caching, retries, refresh intervals, circuit breakers, request deduplication, optimistic mutations, and stale-while-revalidate semantics — the surface TanStack Query gives React, but expressed with Angular signals rather than RxJS/Promises.

It's designed to be opt-in feature by feature: starting with `queryResource()` and zero options gives you exactly `httpResource`. Every additional knob (cache, retry, refresh, circuit breaker) is independent and composable.

## Contents

- [Install](#install)
- [Quick start](#quick-start)
- [Core concepts](#core-concepts)
  - [Resources](#resources)
  - [Cache + cache keys](#cache--cache-keys)
  - [Stale-while-revalidate](#stale-while-revalidate)
  - [Interceptors](#interceptors)
- [`queryResource`](#queryresource)
- [`mutationResource`](#mutationresource)
- [`manualQueryResource`](#manualqueryresource)
- [`infiniteQueryResource`](#infinitequeryresource)
- [`streamResource` (SSE / WebSocket)](#streamresource-sse--websocket)
- [Caching](#caching)
- [Circuit breakers](#circuit-breakers)
- [Transitions & Suspense](#transitions--suspense)
- [Pausing a resource](#pausing-a-resource)
- [Default options (`provideResourceOptions`)](#default-options-provideresourceoptions)
- [Composition (retry / refresh / keepPrevious)](#composition-retry--refresh--keepprevious)
- [Testing](#testing)
- [Recipes](#recipes)

## Install

```bash
npm install @mmstack/resource
```

## Quick start

A plain `queryResource()` works with nothing but `provideHttpClient()` — an in-memory cache is wired up by default. To turn caching on you add the interceptors (below) and opt resources into it per request. `provideQueryCache()` is **optional**: call it only when you want persistence (IndexedDB), cross-tab sync, or to tune the global TTL/stale defaults — it overrides the in-memory default.

Recommended app config — interceptors plus `provideQueryCache()` for a tuned, persistent cache:

```typescript
import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { ApplicationConfig } from '@angular/core';
import {
  createCacheInterceptor,
  createDedupeRequestsInterceptor,
  provideQueryCache,
} from '@mmstack/resource';

export const appConfig: ApplicationConfig = {
  providers: [
    provideQueryCache(),
    provideHttpClient(
      withInterceptors([
        createCacheInterceptor(),
        createDedupeRequestsInterceptor(),
      ]),
    ),
  ],
};
```

```typescript
import { Injectable, isDevMode, untracked } from '@angular/core';
import {
  createCircuitBreaker,
  mutationResource,
  queryResource,
} from '@mmstack/resource';

type Post = { userId: number; id: number; title: string; body: string };

@Injectable({ providedIn: 'root' })
export class PostsService {
  private readonly endpoint = 'https://jsonplaceholder.typicode.com/posts';
  private readonly cb = createCircuitBreaker();

  readonly posts = queryResource<Post[]>(() => ({ url: this.endpoint }), {
    keepPrevious: true,
    refresh: 5 * 60_000,
    circuitBreaker: this.cb,
    retry: 3,
    defaultValue: [],
    onError: (err) => isDevMode() && console.error(err),
  });

  private readonly createPostResource = mutationResource(
    (post: Post) => ({ url: this.endpoint, method: 'POST', body: post }),
    {
      circuitBreaker: this.cb,
      onMutate: (post) => {
        const prev = untracked(this.posts.value);
        this.posts.set([...prev, post]);
        return prev; // ctx for rollback
      },
      onError: (_err, prev) => this.posts.set(prev),
      onSuccess: (saved) =>
        this.posts.update((posts) =>
          posts.map((p) => (p.id === saved.id ? saved : p)),
        ),
    },
  );

  createPost(post: Post) {
    this.createPostResource.mutate(post);
  }
}
```

That's enough for caching, deduping, retries, circuit-breaker protection, and optimistic updates. The rest of the README explains each piece.

## Core concepts

### Resources

The library exposes three resource flavors, all built on `httpResource`:

| Function                | Use for                                                  | Triggers on                |
| ----------------------- | -------------------------------------------------------- | -------------------------- |
| `queryResource()`       | Reads. Cached, refreshable, retryable.                   | Reactive request fn change |
| `mutationResource()`    | Writes. Lifecycle hooks, optimistic guesses that revert. | Explicit `.mutate(value)`  |
| `manualQueryResource()` | Reads that should only fire on demand.                   | Explicit `.trigger()`      |

All three return a signal-typed ref — `value()`, `status()`, `error()`, `headers()`, `statusCode()`, plus per-flavor extras (`prefetch`, `mutate`, `trigger`).

### Cache + cache keys

When the cache interceptor is registered (`createCacheInterceptor()`) and a query resource opts in via `cache`, responses are stored in the shared `Cache` keyed by a string derived from the request.

**Default key**: produced by `hashRequest()` (`util/hash-request.ts`). Composition is `${method}${SEP}${url}${SEP}${responseType}[${SEP}params][${SEP}body[${SEP}type]][${SEP}vary]`, where `SEP` is a control-character delimiter (treat keys as opaque) — sorted query params, stable body hashing (incl. `File`/`Blob`/`FormData`/`URLSearchParams`/`ArrayBuffer` markers). **It does not include headers or `HttpContext` by default**, with one exception: a request with a body carries the `Content-Type` header set on it, so the same body under another content type is another request.

A request with a binary body (`Blob`/`File`, `ArrayBuffer`, a typed array, or a `FormData` holding one) is never cached or deduped: the key covers the body's size and type, not its content.

If responses differ per header — different `Authorization` users, `Accept-Language`, a tenant header — opt those headers into the key with `varyHeaders`:

```typescript
queryResource<Post>(() => ({ url, headers }), {
  cache: {
    varyHeaders: ['Authorization'], // per-user cache entries
  },
});
```

Header **values are one-way digested** into the key, never embedded raw — cache keys are persisted to IndexedDB and broadcast across tabs, so secrets must not appear in them. (For the same reason, avoid embedding raw header values in a custom `hash` function.) The exception: known-safe content-negotiation headers (`Accept`, `Accept-Language`, `Content-Language`, `Content-Type`) embed their values raw, keeping keys human-readable. Still call `injectQueryCache().clear()` on logout: the previous user's entries are unreachable under the new key, but linger until their TTL.

For full control over the key (ignoring certain params, custom shapes), a custom `hash` remains available and takes precedence over `varyHeaders`:

```typescript
queryResource<Post>(() => ({ url }), {
  cache: {
    hash: (req) => `posts:${new URL(req.url, location.origin).pathname}`,
  },
});
```

> **Note:** A custom `parse()` does not affect the cache key. Two requests that share a URL but parse differently will share a cache entry containing the _raw_ server response; the parser is applied to the cached value on read.

### Stale-while-revalidate

Cache entries have two durations:

- **`staleTime`** — how long the entry is fresh. Reads within this window return cached data and _do not refetch_.
- **`ttl`** — how long the entry lives in the cache at all. After `ttl`, the entry is evicted.

Between `staleTime` and `ttl`, the cached value is **stale-but-valid**: the resource returns it immediately, then triggers a background fetch to revalidate. Consumers see the cached value first, then the fresh value when it lands.

HTTP `Cache-Control` and `ETag`/`Last-Modified` headers are respected by default. A response with `max-age=60` will be considered fresh for 60s, `stale-while-revalidate=300` extends the stale window by 5 min, and 304 responses are honored. The cache is a private (browser) cache, so the shared-cache directives `s-maxage` and `proxy-revalidate` are ignored. To opt out per-resource, pass `cache: { ignoreCacheControl: true }`.

### Interceptors

Two interceptors ship with the library, both registered via `withInterceptors([...])`:

```typescript
withInterceptors([
  createCacheInterceptor(), // 1. cache lookup + store
  createDedupeRequestsInterceptor(), // 2. dedupe in-flight requests
]);
```

Order matters but only weakly: the cache interceptor short-circuits cached responses before they reach the network, the dedupe interceptor coalesces identical in-flight requests so duplicate consumers share one network round-trip. The order above is the safe default.

**Do you still need both?** Yes — they cover different requests. The cache interceptor has built-in single-flight for **cache-enabled** requests (N concurrent readers of the same stale/missing key share one revalidation, keyed by the _cache key_, incl. `varyHeaders`/custom `hash`). The dedupe interceptor covers everything the cache doesn't see: non-cached `queryResource`s, plain `HttpClient` calls, `DELETE`s, etc., keyed by the request hash. Where they overlap, the cache interceptor coalesces upstream and dedupe degrades to a no-op passthrough — installing both is always safe.

Both default to intercepting only GET. Pass an array to extend: `createCacheInterceptor(['GET', 'HEAD'])`.

To opt a single request out of dedup, attach `noDedupe()` to its context:

```typescript
queryResource(() => ({
  url: '/api/data',
  context: noDedupe(),
}));
```

## `queryResource`

```ts
queryResource<TResult, TRaw = TResult>(
  request: (ctx: RequestContext) => HttpResourceRequest | string | undefined | typeof PAUSED,
  options?: QueryResourceOptions<TResult, TRaw>,
): QueryResourceRef<TResult>
```

`request` is a reactive function. Whenever it returns a new value, a new request is made; returning `undefined` **disables** the resource until the function returns something again. It receives a `RequestContext` whose `paused` token it can return to **pause** instead — see [pausing a resource](#pausing-a-resource).

### Options

| Option                 | Type                                                    | Default            | What it does                                                                                                                                                                                                                                                                  |
| ---------------------- | ------------------------------------------------------- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `defaultValue`         | `TResult`                                               | –                  | Initial value before the first request resolves. When set, `value()` is `TResult`, not `TResult \| undefined`. With `keepPrevious` it is only the value before anything was ever held.                                                                                        |
| `keepPrevious`         | `boolean`                                               | `false`            | Hold the previous `value`, `statusCode`, and `headers` across every gap — a reload, a new request identity (the next page), a fault. `hasValue()` follows the held value. Powered by `linkedSignal`.                                                                          |
| `refresh`              | `number \| { interval?, onFocus?, onReconnect? }`       | –                  | Auto-refetch: a number polls every n ms; the object form adds event triggers — `onFocus` refetches when the tab becomes visible again, `onReconnect` when the browser comes back online. Triggers respect disabled/paused state.                                              |
| `retry`                | `number \| { max, backoff }`                            | `0`                | On failure, retry N times with exponential backoff (default 1000ms × 2^n).                                                                                                                                                                                                    |
| `onError`              | `(err, retryCount, isFinal) => void`                    | –                  | Called on **every** failed attempt. `retryCount` is the number of retries already done (`0` on the first failure). `isFinal` is `true` when no further retry will be scheduled — branch on it to separate per-attempt instrumentation from "user-needs-to-know" side effects. |
| `onFlight`             | `(edge: FlightEdge) => void`                            | –                  | Observe each fetch's lifecycle. See [observing fetch lifecycle](#observing-fetch-lifecycle).                                                                                                                                                                                  |
| `circuitBreaker`       | `true \| CircuitBreaker \| { threshold?, timeout?, … }` | off                | See [circuit breakers](#circuit-breakers).                                                                                                                                                                                                                                    |
| `cache`                | `ResourceCacheOptions`                                  | off                | Enables caching for this resource. See [caching](#caching).                                                                                                                                                                                                                   |
| `triggerOnSameRequest` | `boolean`                                               | `false`            | Re-run even if the request object equals the previous one. Use sparingly.                                                                                                                                                                                                     |
| `register`             | `false \| 'indicator' \| 'suspend'`                     | `false`            | Auto-register into the nearest transition scope. See [transitions & Suspense](#transitions--suspense).                                                                                                                                                                        |
| `displayName`          | `string`                                                | `'resource'`       | What the boundary calls this resource in its error entries when it fails.                                                                                                                                                                                                     |
| `equal`                | `ValueEqualityFn<TResult>`                              | `Object.is`        | Custom equality for the result value (forwarded to `httpResource`).                                                                                                                                                                                                           |
| `equalRequest`         | `(a, b) => boolean`                                     | structural         | Custom equality for the **request** object (controls dedup / refetch). Defaults to a deep structural compare.                                                                                                                                                                 |
| `injector`             | `Injector`                                              | `inject(Injector)` | Use this injector for cache/circuit-breaker resolution. Required if calling outside an injection context.                                                                                                                                                                     |
| `parse`                | `(raw: TRaw) => TResult`                                | identity           | Transform the raw HTTP response. Does not affect cache keys.                                                                                                                                                                                                                  |

### Return shape (`QueryResourceRef<T>`)

| Member           | Type                                                          | Notes                                                                                                                                                                                                                                                                  |
| ---------------- | ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `value`          | `WritableSignal<T>`                                           | The current value. Writable so optimistic mutations can update it.                                                                                                                                                                                                     |
| `status`         | `Signal<ResourceStatus>`                                      | `'idle' \| 'loading' \| 'error' \| 'reloading' \| 'resolved' \| …`                                                                                                                                                                                                     |
| `error`          | `Signal<unknown>`                                             | –                                                                                                                                                                                                                                                                      |
| `headers`        | `WritableSignal<HttpHeaders \| undefined>`                    | Held when `keepPrevious: true`.                                                                                                                                                                                                                                        |
| `statusCode`     | `WritableSignal<number \| undefined>`                         | –                                                                                                                                                                                                                                                                      |
| `isLoading`      | `Signal<boolean>`                                             | –                                                                                                                                                                                                                                                                      |
| `hasValue`       | `Signal<boolean>`                                             | –                                                                                                                                                                                                                                                                      |
| `hasContent`     | `() => boolean`                                               | Whether `value()` has something to show. Unlike `hasValue()`, a value held through a failed reload counts. See [outcome as a value](#outcome-as-a-value).                                                                                                              |
| `outcome`        | `Signal<T \| Loading \| ErrorSentinel>`                       | The value plane as one read: the value, `undefined`, or a `loading` / `error` sentinel. See [outcome as a value](#outcome-as-a-value).                                                                                                                                 |
| `disabled`       | `Signal<boolean>`                                             | `true` when network is offline, circuit breaker is open, or `request()` returned `undefined`.                                                                                                                                                                          |
| `disabledReason` | `Signal<'offline' \| 'circuit-open' \| 'no-request' \| null>` | Why the resource is disabled. `null` when enabled. Branch your UI on this rather than parsing combined state.                                                                                                                                                          |
| `reload`         | `() => void`                                                  | Force a refetch (ignores `staleTime` for the next request).                                                                                                                                                                                                            |
| `abort`          | `() => void`                                                  | Cancel the in-flight load, keeping the current value (`status` → `'local'`). The request is genuinely torn down and an aborted response never reaches the cache; a later `reload()`/request change loads normally. No-op when idle. `scope.abortPending()` calls this. |
| `prefetch`       | `(req?) => Promise<void>`                                     | Warm the cache without subscribing. Silently skips on slow connections (`saveData` / 2g).                                                                                                                                                                              |
| `destroy`        | `() => void`                                                  | –                                                                                                                                                                                                                                                                      |

### Outcome as a value

`outcome()` reads a resource's value plane as one value: the data, `undefined` when nothing was requested, or a [sentinel](https://www.npmjs.com/package/@mmstack/primitives#sentinels) from `@mmstack/primitives` when there is nothing to show (`loading`) or the request failed (`error`). It is the read `use()` in a `latest()` derivation is built on, and it composes with the sentinel helpers (`isLoading`, `isError`, `ifError`, `joinAbsorbers`):

```ts
import { isError, isLoading } from '@mmstack/primitives';

const user = queryResource<User>(() => `/api/users/${id()}`, {
  keepPrevious: true,
});

const label = computed(() => {
  const out = user.outcome();
  if (isLoading(out)) return 'Loading…';
  if (isError(out)) return 'Could not load the user';
  return out?.name ?? 'No user selected';
});
```

| ref      | status                                       | content        | `outcome()`                                                                                                    |
| -------- | -------------------------------------------- | -------------- | -------------------------------------------------------------------------------------------------------------- |
| query    | `error`                                      | either         | an `error` sentinel. With `keepPrevious`, `value()` keeps showing the held value and `hasContent()` stays true |
| query    | `loading` / `reloading`                      | no             | a `loading` sentinel                                                                                           |
| query    | `loading` / `reloading`                      | yes            | the value (a reload with a held value)                                                                         |
| query    | `resolved` / `local`                         | yes            | the value                                                                                                      |
| query    | `idle` (disabled, paused, not requested yet) | no             | `undefined`: absence is a value, not a trigger                                                                 |
| infinite | any                                          | over `pages()` | the same rows, with content = at least one page loaded                                                         |
| mutation | `idle`                                       | –              | `undefined`, before the first mutation and again after each one settles                                        |
| mutation | `loading`                                    | –              | a `loading` sentinel                                                                                           |
| mutation | `resolved`                                   | –              | the result, or `DONE` when the result is `undefined`                                                           |
| mutation | `error`                                      | –              | an `error` sentinel                                                                                            |

Content is `hasContent()`. It differs from `hasValue()` in one row: `hasValue()` follows Angular and turns false on error even while a `keepPrevious` value is still displayed, while `hasContent()` stays true because `value()` still has something to show. A transition scope reads `hasContent()`, so a failed background reload keeps its content on screen and reports the failure beside it instead of blanking the boundary. With a `defaultValue`, `value()` is never `undefined`, so there is always content and `outcome()` never says `loading`.

Each distinct failure is minted once: re-reading `outcome()` returns the same sentinel, and its cause is reported once to the installed reporter: `provideSentinelTelemetry()` from `@mmstack/telemetry-core` in an app, or `setErrorReporter` from `@mmstack/primitives` without DI. The sentinel itself carries no message; `error()` still has the cause.

A mutation settles back to `idle` right after it resolves, so its result or `DONE` is visible while `status()` is `'resolved'`, which is when `onSuccess` and `onSettled` run. `DONE` means the result is `undefined`; `null` is a value. Angular's `HttpClient` hands an empty body (a 204) back as `null`, so to get `DONE` for it, map it in `parse`: `parse: (body) => body ?? undefined`.

`value()`, `status()`, `error()` and `hasValue()` are unchanged; `outcome()` and `hasContent()` are additions.

### Raw responses: `queryResource.text` / `.arrayBuffer` / `.blob`

Mirroring Angular's `httpResource` sub-functions, these variants deliver the body without JSON parsing. The full option set (cache, retry, refresh, circuit breaker, prefetch) applies to all of them.

```ts
const csv = queryResource.text(() => '/api/report.csv');
csv.value(); // string | undefined

const model = queryResource.arrayBuffer(() => '/api/model.bin');
const invoice = queryResource.blob(() => '/api/invoice.pdf');

// parse maps the raw body; TRaw is string for the text variant
const rows = queryResource.text(() => '/api/report.csv', {
  parse: (s) => s.split('\n'),
});
```

A raw variant caches under a distinct key, so a JSON and a text query for the same URL never serve each other's body.

The main reason these exist is keeping a large parse off the main thread. `response.json()` on a 20MB body blocks the thread that paints. Fetch it here as text or an `ArrayBuffer` (interceptors and auth intact), then hand it to a Web Worker to parse and own; a buffer moves zero-copy via `transfer()` from [`@mmstack/worker`](https://www.npmjs.com/package/@mmstack/worker). One caveat when combining the cache with `transfer()`: transferring detaches the cached buffer, so copy it first (`buf.slice(0)`) or disable the cache for that query. Dev mode warns if a detached buffer is ever served from the cache.

### Observing fetch lifecycle

`onFlight` receives one edge per lifecycle step of each fetch, synchronously and without the
value. Every fetch gets a 1-based `generation` with one `start` and one terminal edge:

- `landed` — the fetch resolved.
- `failed` — the fetch errored after all retries. A retry is part of the same generation.
- `superseded` — a newer fetch started first (the request changed). Emitted before the next `start`.
- `aborted` — the fetch was torn down with no successor: `abort()`, a value write, the request
  became `undefined` (or offline / circuit open), or `destroy()`.

A `reload()` while a fetch is in flight does nothing, so it emits nothing. A paused resource
emits nothing. A cache hit still runs the fetch through the cache interceptor, so it is a
`start` + `landed` pair. Without `onFlight` no observer is created.

Count the fetches a search-as-you-type box throws away:

```ts
let wasted = 0;

const results = queryResource<Hit[]>(
  () => ({ url: '/api/search', params: { q: query() } }),
  {
    onFlight: ({ phase }) => {
      if (phase === 'superseded') wasted++;
    },
  },
);
```

Set an app-wide default with `provideQueryResourceOptions({ onFlight })`. A resource that sets
its own `onFlight` calls only its own; the default is not called for it.

## `mutationResource`

```ts
mutationResource<TResult, TRaw, TMutation, TCTX, TICTX>(
  request: (params: TMutation) => HttpResourceRequest | undefined,
  options?: MutationResourceOptions<...>,
): MutationResourceRef<TResult, TMutation, TICTX>
```

Unlike `queryResource`, a mutation only fires when you call `.mutate(value)`. It cannot be cached (and intentionally rejects `cache`, `keepPrevious`, and `refresh` options).

### Lifecycle hooks

```typescript
mutationResource(
  (post: Post) => ({ url: '/posts', method: 'POST', body: post }),
  {
    onMutate: (post, initialCtx) => {
      // 1. fires synchronously before the request
      // return a ctx value that's passed to the other hooks
      const prev = untracked(this.posts.value);
      this.posts.set([...prev, post]);
      return prev;
    },
    onError: (err, ctx /* = prev */) => {
      // 2a. fires on failure — use ctx to roll back
      this.posts.set(ctx);
    },
    onSuccess: (saved, ctx) => {
      // 2b. fires on success — replace the optimistic entry with server truth
      this.posts.update((posts) =>
        posts.map((p) => (p.id === saved.id ? saved : p)),
      );
    },
    onSettled: (ctx) => {
      // 3. fires after either branch — cleanup, refetch, etc.
    },
  },
);
```

The `TCTX` returned from `onMutate` flows into `onError` / `onSuccess` / `onSettled`. The optional `initialCtx` second arg to `.mutate(value, initialCtx)` flows into `onMutate` as its second argument.

### Guesses that revert (`optimistic`)

`onMutate` / `onError` is write-then-rollback: you write the guess and undo it yourself. The `optimistic` option is the other way round. Each run opens a transaction on the nearest transition scope and hands it to you with the mutation value; guesses laid on it are gone when the run settles, whether it succeeded, failed, was superseded by a newer `mutate()` or the resource was destroyed. Nothing to undo by hand, and a failed POST never leaves a phantom row.

```typescript
const liked = guessable(signal(false)); // from @mmstack/primitives

const like = mutationResource(
  (on: boolean) => ({
    url: `/api/posts/${id}/like`,
    method: 'POST',
    body: { on },
  }),
  {
    optimistic: (on, tx) => tx.guess(liked, on), // every reader sees it now
    onSuccess: (res) => liked.set(res.on), // the server's answer replaces the guess
  },
);
```

Guesses go through either tier from `@mmstack/primitives`: `tx.guess(node, value)` on a `guessable` (every reader, including request functions, sees it) or `tx.overlay(view)` of an `optimistic` / `optimisticStore` (only readers of the view see it). On success the run completes after the result, a render, and the loads it started (an `invalidates` refetch) have landed, so the guess gives way to fresh data rather than to the old value. On failure the guesses go and authoritative writes made inside `optimistic` are undone; `lastFailure` latches as usual. Latest-wins aborts the older run the moment the newer one starts; with `queue` each run lays its guesses when it starts. `optimistic` runs after `onMutate`, and throwing from it cancels the mutation like a throwing `onMutate`. While a run is open the scope's display hold is on (`scope.hold`, `*mmTransition`), as for any transaction.

### Awaiting a mutation (`mutateAsync`)

`.mutate()` is fire-and-forget. When you need to `await` the outcome — a form submit handler, an async validator — use `.mutateAsync()`, which returns a `Promise` that resolves with the result or rejects with the error. The lifecycle hooks still run exactly as with `.mutate()`.

```typescript
try {
  const saved = await createPost.mutateAsync(post);
  router.navigate(['/posts', saved.id]);
} catch (e) {
  if (e instanceof MutationCancelledError) return; // never ran — see below
  toast.error('Failed to save');
}
```

If the mutation never completes — superseded by a newer one (latest-wins), dropped from the queue (`clearQueue()` / a `key` change), abandoned on `destroy()`, or its `request()` returned `undefined` — the promise rejects with a `MutationCancelledError` whose `.type` (`MutationCancellationReason`) tells you which. Awaiters that don't expect cancellation should rethrow it. (Plain `.mutate()` has no promise, so it never produces an unhandled rejection.)

### Queuing

By default a `.mutate()` call while another mutation is in flight supersedes it: the newer request goes out, the older one settles as cancelled (its `onSettled` runs, a `mutateAsync()` awaiting it rejects with a `MutationCancelledError` of type `'superseded'`), and dev mode warns. With `queue: true`, mutations run one after another instead and nothing is dropped:

```typescript
mutationResource(request, { queue: true });
```

Queued mutations sit in a signal-backed queue and execute one at a time. The queue **persists across resource-disabled states** — if the circuit breaker opens or the network drops, queued mutations stay pending and run when the resource recovers. This is intentional for resilience (think "POST goes out when we're back online"), but it does mean a queued mutation can fire long after the user triggered it. Don't enable `queue` if that's surprising in your UX.

### Offline persistence (`persist`)

Take the queue one step further: with `persist`, accepted-but-unsettled mutations survive an **app close** (IndexedDB) and replay when a `mutationResource` with the same `persist.key` is next instantiated while online — or on network regain:

```typescript
mutationResource(
  (n: Note) => ({ url: '/api/notes', method: 'POST', body: n }),
  {
    queue: true,
    persist: {
      key: 'save-note', // stable identity of this mutation KIND across sessions
      // serialize / deserialize for non-structured-cloneable payloads; ttl (default 7 days);
      // keepOnError: boolean | (err, { replayed }) => boolean — retry transient failures
    },
  },
);
```

Replay runs through the normal lifecycle — `onMutate`/`onSuccess`/`onError` fire with their lexical closures intact (which is why activation is at resource instantiation), and `onError` receives `{ replayed: true }` so reconciliation policy stays yours. Ordering is per-key FIFO for queued resources; a non-queue resource replays only the newest stash (its usual latest-wins). `invalidates` fires for replayed successes too, so server truth wins after a replay.

For "3 changes waiting to sync" UX there's `injectPendingMutations()` — a live signal of every stashed mutation across the app, plus a `flush()` for a manual "sync now" button.

**Multi-tab apps are handled**: a per-key Web Lock elects ONE tab as the replayer (no double-sends), a dying tab hands over automatically (Web Locks release on close/crash, and the successor re-syncs from disk first — settled rows never re-send, leftovers replay), and pending badges stay live across tabs via `BroadcastChannel`. A row stashed by a _living_ sibling tab is visible everywhere but only ever sent by its owner.

**The honest limit is delivery, not tabs**: semantics are AT-LEAST-ONCE — a close between sending a replay and its response re-sends next time. Make replayed requests idempotent (e.g. an idempotency-key header derived from the stash) and you're safe everywhere.

### Declarative invalidation (`invalidates`)

After a successful mutation, related query caches usually need refreshing. Instead of wiring `injectQueryCache().invalidatePrefix(...)` into `onSuccess` by hand, declare it:

```typescript
mutationResource(
  (p: Post) => ({ url: '/api/posts', method: 'POST', body: p }),
  {
    invalidates: ['/api/posts'], // every cached entry under /api/posts (any method, params, subpaths, varyHeaders variants)
  },
);

// or derived from the result:
mutationResource(request, {
  invalidates: (saved) => ['/api/posts', `/api/users/${saved.authorId}`],
});
```

Strings are URL prefixes matched against the request URL of every cached entry, regardless of HTTP method (so a POST-bodied search cached under the same URL is cleared too). Plain prefix matching also catches sibling paths sharing the prefix (`/api/posts-archive`) — pass `'/api/posts/'` or an exact URL to narrow. Keys a custom `hash` merely _prepends_ a namespace to (e.g. a tenant/`sub`) are still matched; keys that abandon the auto shape entirely need an `invalidateMatcher: (urlPrefix) => (key) => boolean` (set per-mutation or globally via `provideMutationResourceOptions`), or manual `injectQueryCache().invalidateWhere`.

### Re-firing with an identical body (`triggerOnSameRequest`)

A mutation is an imperative command, so by default an identical `mutate(body)` while one is in flight is **deduplicated** (double-click protection). When a repeat with the same body _must_ fire — e.g. a "resend" button — set `triggerOnSameRequest: true`, and every `mutate()` fires regardless of whether the body changed.

```typescript
mutationResource(request, { triggerOnSameRequest: true });
```

A mutation also honours the `register` option — but it registers the **mutation ref itself** into the transition scope (its internal query is never registered), so a `<mm-suspense>`/transition reacts to the mutation's own `pending` state. See [transitions & Suspense](#transitions--suspense).

### File uploads & progress (`multipart/form-data`)

There's no special upload API — return a `FormData` body and `HttpClient` sets the `multipart/form-data` boundary for you. Opt into upload progress with `reportProgress: true` and read the `progress` signal (an `HttpProgressEvent`).

```typescript
const upload = mutationResource<UploadResult, UploadResult, FormData>((form) => ({
  url: '/api/upload',
  method: 'POST',
  body: form,
  reportProgress: true, // opt in to progress events
}));

// trigger it:
const form = new FormData();
form.append('file', file);
upload.mutate(form);

// derive a percentage in a computed / template:
readonly pct = computed(() => {
  const p = upload.progress();
  return p?.total ? Math.round((p.loaded / p.total) * 100) : null;
});
```

A `File`, a `Blob` or a `FormData` holding one is the same request only when it is the same object, so another file is always sent, also while one is in flight. To send the **same** `FormData` object again while it is in flight, pair it with `triggerOnSameRequest: true`.

### Return shape (`MutationResourceRef<T, TMutation>`)

| Member                           | Type                                                         | Notes                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mutate`                         | `(value, ctx?) => void`                                      | Trigger the mutation (fire-and-forget).                                                                                                                                                                                                                                                                                                                                               |
| `mutateAsync`                    | `(value, ctx?) => Promise<TResult>`                          | Trigger and `await` the result; rejects with the error or a `MutationCancelledError`.                                                                                                                                                                                                                                                                                                 |
| `current`                        | `Signal<TMutation \| null>`                                  | The value currently being mutated (or `null` if idle).                                                                                                                                                                                                                                                                                                                                |
| `lastFailure`                    | `Signal<MutationFailure \| undefined>`                       | The last failed mutation's `{ error, generation }`, until the next `mutate()` starts (outlives `error()`, which clears with the request); `generation` grows by one per failure.                                                                                                                                                                                                      |
| `progress`                       | `Signal<HttpProgressEvent \| undefined>`                     | Upload/download progress when `reportProgress: true`.                                                                                                                                                                                                                                                                                                                                 |
| `status` / `error` / `isLoading` | as in `QueryResourceRef`                                     | –                                                                                                                                                                                                                                                                                                                                                                                     |
| `disabled` / `disabledReason`    | `Signal<boolean>` / `Signal<MutationDisabledReason \| null>` | `disabledReason()` is `'offline'`, then `'circuit-open'` (only while the breaker is fully open; a half-open breaker lets its trial through), then `'in-flight'` while a mutation runs on a resource without `queue`; `null` when a mutation can start. `disabled()` is `disabledReason() !== null`. With `queue`, an in-flight mutation does not disable: a new `mutate()` is queued. |
| `headers` / `statusCode`         | as in `QueryResourceRef`                                     | Response metadata, when available.                                                                                                                                                                                                                                                                                                                                                    |
| `outcome`                        | `Signal<T \| Loading \| ErrorSentinel \| Done>`              | `undefined` while idle, a `loading` sentinel while running, then the result (`DONE` for an `undefined` result) or an `error` sentinel. See [outcome as a value](#outcome-as-a-value).                                                                                                                                                                                                 |
| `hasContent`                     | `() => boolean`                                              | Always `true`: a mutation never suspends or blanks a boundary.                                                                                                                                                                                                                                                                                                                        |

(Mutations deliberately don't expose `value`, `hasValue`, `set`, `update`, or `prefetch` — those don't make sense for one-off writes.)

## `manualQueryResource`

Same shape as `queryResource`, but only fires when you call `.trigger()`. Useful for searches, "load more" buttons, and any read that shouldn't fire on construction.

```typescript
const search = manualQueryResource<SearchResult[]>(() => ({
  url: '/api/search',
  params: { q: this.query() },
}));

// in a handler:
onSubmit() {
  search.trigger();
}
```

`.trigger()` re-evaluates the `request()` function and fires. Everything else (`value`, `status`, `error`, retry, cache, etc.) works identically, with two manual-specific rules:

- `register: 'suspend'` treats an untriggered query as ready. A suspense boundary only holds while a triggered load is in flight, so a page with an export button never blanks waiting for a click.
- `pause` holds a `trigger()` made while paused: the request fires on resume and the returned promise settles from it (several triggers while paused collapse into one request).

Every `trigger()` fetches, even when the request equals the previous one. The promise resolves with the value of that load, rejects with the error once retries are exhausted, and rejects with an `AbortError` when the load is aborted (`abort()`, a value write, a disabled request) or the resource is destroyed.

## `infiniteQueryResource`

Paginated queries: one page request at a time, accumulated into a `pages` signal. Cursor- and offset-based pagination both fit through `getNextPageParam` — return `null`/`undefined` to signal "no more pages". Each page request inherits the full `queryResource` feature set (per-page caching, retries, circuit breaker, refresh triggers).

```typescript
const posts = infiniteQueryResource<PostPage, PostPage, number>(
  ({ pageParam }) => ({ url: '/api/posts', params: { page: pageParam } }),
  {
    initialPageParam: 0,
    getNextPageParam: (last, all) =>
      last.items.length < 20 ? null : all.length,
    cache: true,
  },
);
```

```html
@for (page of posts.pages(); track $index) { @for (post of page.items; track
post.id) { ... } }
<button (click)="posts.fetchNextPage()" [disabled]="!posts.hasNextPage()">
  @if (posts.isFetchingNextPage()) { Loading… } @else { Load more }
</button>
```

- `fetchNextPage()` is a no-op while a page is in flight or when exhausted.
- `reload()` refetches the **current** page — the result replaces its slot instead of appending a duplicate.
- `reset()` drops all pages and refetches from `initialPageParam`.
- The request fn receives the same context as `queryResource` plus `pageParam`, so pausing works identically: `({ pageParam, paused }) => (active() ? requestFor(pageParam) : paused)`.

For rendering, compose with the primitives mappers instead of reaching for a built-in projection — `pages` is a plain signal:

```typescript
// flat item list across pages
const items = computed(() => posts.pages().flatMap((p) => p.items));
// stable per-item mappings: appending page 4 doesn't recreate pages 1-3's row VMs;
// `item` is a signal, so a row VM that reads `item()` follows a refetched (new) object
const rows = mapArray(items, (item) => buildRowVm(item), {
  key: (item) => item.id,
});
```

## `streamResource` (SSE / WebSocket)

A live-connection resource with the standard status surface — so a stream participates in transition scopes, suspense boundaries, and `latest()` like any other resource:

```typescript
import { streamResource, sse, websocket } from '@mmstack/resource';

const prices = streamResource<PriceTick>(
  () => `/api/prices/${symbol()}/stream`,
  {
    transport: sse(), // or websocket(), or your own StreamTransport
    register: 'indicator',
  },
);

prices.value(); // the latest message
prices.connected(); // live-connection indicator (the dot in the corner)
```

Semantics, in the order you'll meet them:

- **`status` is `'loading'` until the first message** — a connection with no data yet is honestly not ready — then `'resolved'` with `value` tracking every message. `connected` is a separate signal: connection state for UX, independent of data readiness.
- **Drops reconnect, the value holds.** Connection failures retry with exponential backoff (1s base, 30s cap, **persistent by default** — a live connection's job is to be alive; pass `reconnect: 0` for single-shot or `{ max, backoff }` to tune). The last value stays readable through the outage; only _exhausted_ retries surface as `status: 'error'`, and `reload()` starts a fresh attempt budget.
- **Offline-aware**: while offline nothing burns attempts; regain reconnects immediately with a fresh ladder.
- **Reactive source**: a URL change tears the old connection down and connects anew; returning `undefined` disconnects (`status: 'idle'`) — the disable lever.
- **`abort()`** disconnects and _stays_ disconnected, keeping the current value (`status: 'local'`) — so `scope.abortPending()` reaches streams; `reload()` or a source change resumes.
- **`pause`** closes the live connection while a condition holds (`true` = the surrounding Activity boundary, or any predicate / `Signal<boolean>`) and reconnects on a fresh ladder when it lifts. Value and status are kept, so nothing flickers on resume; `connected()` is `false` meanwhile.
- **SSR-safe by never connecting on the server** (a stream never settles, so connecting would wedge serialization). Streams are client-only by design.

Messages default to `JSON.parse`; both built-ins take a `deserialize` (and `sse()` an `event` name, `websocket()` `protocols`). The `transport` seam is the extension point: a custom `StreamTransport` maps any connection-shaped thing (a shared STOMP client's topic subscription, a worker port) onto `emit`/`open`/`fail`, and the reconnect/status machinery comes free. Event-shaped consumers (streams of commands rather than state) bridge with `toObservable(res.value)`.

### Sending messages (bidirectional streams)

The return type follows the transport. `sse()` is read-only; `websocket()` (or any custom transport whose connection has a `send` method, a `BidiStreamTransport`) yields a `BidiStreamResourceRef` with `send()`:

```typescript
const chat = streamResource<ChatEvent, ChatCommand>(() => '/api/chat/socket', {
  transport: websocket(), // serialize defaults to JSON.stringify
  outbox: true, // optional: queue while disconnected, flush in order on open
});

chat.send({ type: 'message', text }); // true = delivered (or queued), false = dropped
```

`send()` always writes to whichever connection is live right now, so a reconnect never leaves you holding a dead socket. Without `outbox`, a send while disconnected (connecting, offline, paused, aborted) is dropped and returns `false`; with it, messages queue for the current connection identity: a source change, `reload()`, `abort()` or `destroy()` discards the queue, and once retries are exhausted (`status: 'error'`) `send()` returns `false` rather than queueing into a connection that will never come. Messages queued before the stream has ever connected (source still `undefined`) are the one exception: with no old connection to be addressed to, they ride into the first one. The queue is opt-in on purpose: after a long reconnect wait, the whole backlog hits the server at once.

## Caching

### `provideQueryCache(options?)`

Overrides the shared `Cache` in the root injector. It's optional — without it `queryResource` falls back to an in-memory cache (no persistence, no cross-tab sync). Call `provideQueryCache()` to add IndexedDB persistence, cross-tab sync, or to tune the global TTL/stale defaults.

```typescript
provideQueryCache({
  staleTime: 60_000, // default freshness, default: 1 hour
  ttl: 5 * 60_000, // default eviction, default: same as staleTime
  cleanup: { maxSize: 100 }, // max entries before LRU eviction
  persist: true, // mirror to IndexedDB
  version: 1, // bumping invalidates persisted entries
  syncTabs: true, // sync invalidations across tabs via BroadcastChannel
});
```

### `ResourceCacheOptions` (per-resource `cache: { … }`)

| Field                | Default                  | Notes                                                                                                                |
| -------------------- | ------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `staleTime`          | from `provideQueryCache` | Per-resource override.                                                                                               |
| `ttl`                | from `provideQueryCache` | Per-resource override.                                                                                               |
| `hash`               | `hashRequest`            | Custom cache key function. See [cache + cache keys](#cache--cache-keys).                                             |
| `persist`            | `false`                  | Mirror this resource's responses to IndexedDB (only effective if the cache itself was created with `persist: true`). |
| `ignoreCacheControl` | `false`                  | Ignore HTTP `Cache-Control` directives and use only `staleTime`/`ttl`.                                               |

Pass `cache: true` as a shorthand for "use the cache with defaults," or `cache: { … }` for fine-tuning.

### IndexedDB persistence

When `provideQueryCache({ persist: true })` is set, the cache mirrors entries to IndexedDB on write and rehydrates on app start. Entries that are still fresh come back as if the page never reloaded.

Bumping `version` invalidates the entire persisted store — useful when your response shapes change. The cache stores `Cache-Control` metadata alongside the value, so persisted entries respect the same freshness rules as in-memory ones.

You can also opt-in to persistance on a per-resource basis via the cache settings.

`HttpHeaders` and `HttpParams` are serialized to plain objects for storage. Non-serializable values in headers (functions, references) are dropped silently — if you depend on something custom in headers, use a custom `hash` instead of relying on persistence to round-trip it.

### Cross-tab sync

With `syncTabs: true`, cache invalidations and updates broadcast via `BroadcastChannel`. Tab A writes a fresh response, Tab B sees it — no extra network call. SSR-safe (the channel is created only in the browser).

### Manual control: `injectQueryCache()`

```typescript
const cache = injectQueryCache<MyResponse>();
cache.invalidateUrlPrefix('/api/posts'); // drop every entry under a URL prefix, any method
cache.invalidateWhere((key) => key.includes('userId=42')); // arbitrary predicates
cache.invalidatePrefix('raw-key-prefix'); // match the raw key string from its start
cache.clear(); // drop EVERYTHING — memory, persisted rows, other tabs
cache.store(key, new HttpResponse({ body: value }), staleTime, ttl); // imperative write
```

Auto-generated keys have the shape `${method}${SEP}${url}${SEP}${responseType}[${SEP}params][${SEP}body[${SEP}type]][${SEP}vary]`, where `SEP` is a content-rare control-character delimiter (treat keys as opaque — don't hand-build them). `invalidateUrlPrefix(urlPrefix)` is the common move: it recovers the URL field structurally, so it matches **any** HTTP method and even keys a custom `cache.hash` prepends a namespace to. For a fully-custom key scheme it takes an optional `match` (`(urlPrefix) => (key) => boolean`). Call `clear()` on logout so no prior user's responses survive. For observability there's a read-only `cache.stats()` signal (`{ size, hits, misses }`) — handy for a debug panel; it deliberately exposes no mutation surface.

Prefer the declarative [`invalidates`](#declarative-invalidation-invalidates) option on `mutationResource` for the common "mutation succeeded → refresh related queries" case.

## Circuit breakers

A circuit breaker pauses requests to an endpoint after a configurable number of failures and tries again after a timeout. Three states:

- **`CLOSED`** — normal operation, requests go through.
- **`OPEN`** — failure threshold hit; new requests are short-circuited (the resource's `disabled()` returns `true`).
- **`HALF_OPEN`** — after the timeout, one probe request is allowed. Success → back to `CLOSED`, failure → back to `OPEN`.

```typescript
const cb = createCircuitBreaker({
  threshold: 5, // open after 5 failures
  timeout: 30_000, // probe after 30s
  shouldFail: (err) => true, // which errors count as failures
  shouldFailForever: (err) => false, // which errors permanently break the circuit (e.g. 401)
});

queryResource(() => ({ url: '/api/data' }), { circuitBreaker: cb });
mutationResource(() => ({ url: '/api/posts', method: 'POST' }), {
  circuitBreaker: cb,
});
```

Sharing one `cb` across multiple resources means a flaky endpoint trips the breaker once and protects every consumer, and destroying one of those resources leaves the shared breaker running for the rest. Per-resource breakers (`circuitBreaker: true` or `circuitBreaker: { threshold: 3 }`) create independent state. `circuitBreaker: false` turns the breaker off for one resource, even when a provider default enables it.

> The misspelled `treshold` field is still accepted as a deprecated alias for `threshold` (it'll be removed in a future major).

### App-wide defaults

```typescript
provideCircuitBreakerDefaultOptions({
  threshold: 10,
  timeout: 60_000,
});
```

Every `createCircuitBreaker()` call without explicit options will pick these up.

### `shouldFailForever` and `hardReset()`

For errors that won't resolve themselves (401 with an invalid token, 403 from a permission boundary), `shouldFailForever` permanently opens the breaker — no probe retries, no timeout. The resource stays `disabled` until you explicitly recover.

```typescript
const cb = createCircuitBreaker({
  shouldFailForever: (err) =>
    err instanceof HttpErrorResponse && [401, 403].includes(err.status),
});
```

To recover (e.g. after the user re-authenticates), call `hardReset()`:

```typescript
authService.refreshToken().subscribe(() => {
  cb.hardReset(); // clears failure count, drops permanent-open, breaker back to CLOSED
});
```

`hardReset()` is also useful for testing — it gives you a "back to factory state" handle without reconstructing the breaker.

## Transitions & Suspense

Resources plug into `@mmstack/primitives`' [transition scope](https://www.npmjs.com/package/@mmstack/primitives#concurrency--transitions) — the machinery behind Suspense boundaries and route transitions. Set `register` and the resource adds itself to the nearest scope (and removes itself on destroy), so a `<mm-suspense>` boundary or a `<mm-transition-outlet>` can coordinate its loading state:

The boundary provides the scope, so the resource has to register from **inside** it — i.e. the data-owning component sits within the `<mm-suspense>` tags (registration resolves the scope up the injector tree). A query declared on the same component that _renders_ the boundary is above it and won't be captured.

```typescript
import { Component, input } from '@angular/core';
import { SuspenseBoundary } from '@mmstack/primitives';
import { queryResource } from '@mmstack/resource';

@Component({ selector: 'user-profile', template: `{{ user.value()?.name }}` })
class UserProfile {
  readonly id = input.required<string>();
  // `register: 'suspend'` registers into the nearest scope (the
  // <mm-suspense> above) and blocks its first paint until a value lands.
  readonly user = queryResource<User>(() => `/api/users/${this.id()}`, {
    register: 'suspend',
  });
}

@Component({
  selector: 'user-page',
  imports: [SuspenseBoundary, UserProfile],
  template: `
    <mm-suspense>
      <span placeholder>Loading…</span>
      <user-profile [id]="id()" />
    </mm-suspense>
  `,
})
class UserPage {
  readonly id = input.required<string>();
}
```

- `register: 'indicator'` — register for the **pending indicator + hold-stale**; does _not_ block first paint. The right choice for in-region data: the boundary shows the held value with `aria-busy`, not a placeholder.
- `register: 'suspend'` — register as **suspending**: the boundary holds its placeholder until this resource has a value (full Suspense). The right choice for data the subtree can't render without.
- `false` / omitted — don't register.

A failed registration (query, manual or infinite) takes the boundary to its error slot (nothing to show) or keeps its held content and reports the failure beside it (`keepPrevious`), and the boundary's `retryAll()` re-runs it through `reload()`; see [Suspense & the census](https://www.npmjs.com/package/@mmstack/primitives#suspense--the-census). The boundary's error entries call a registration by its `displayName` option (`register: 'suspend', displayName: 'orders'`), or `'resource'` without one. A registered mutation drives `pending` and `aria-busy` but never suspends or blanks a boundary (`register: 'suspend'` behaves as `'indicator'` and warns once in dev mode). Its last failure stays in the boundary's `errored()` after the mutation returns to idle, until it is dismissed or the next `mutate()` starts, and `retryAll()` does not re-send it. The same failure is on the ref as `lastFailure()`.

Combine with `keepPrevious: true` so reloads hold the last value instead of flashing empty — then a `<mm-suspense>` shows the placeholder only on the genuine first load, and `startTransition` (from `@mmstack/primitives`) can reveal a multi-resource update in one frame. For navigation, `@mmstack/router-core`'s `<mm-transition-outlet>` keeps the current route on screen until the incoming route's registered resources settle.

## Pausing a resource

The request fn can return `ctx.paused` (the `PAUSED` token) to **pause** the resource: it holds its current value and last request, stops polling, and does **not** refetch on resume unless the request changed. This is distinct from returning `undefined` (which _disables_ — a disabled resource may refetch when re-enabled; a paused one resumes exactly where it left off). It pairs with keep-alive (`MmActivity` / `injectPaused`) so a hidden tab's queries go quiet without losing their data:

```typescript
import { injectPaused } from '@mmstack/primitives';

class Panel {
  private readonly paused = injectPaused(); // true while the tab is hidden by *mmActivity

  readonly data = queryResource<Data>((ctx) =>
    this.paused() ? ctx.paused : `/api/data/${this.id()}`,
  );
}
```

### Auto-pausing (`pause` option)

The manual wiring above is fully automatic with the opt-in `pause` option:

```typescript
// follow the surrounding Activity boundary (MmActivity / providePaused);
// a no-op outside one, so this is safe to default app-wide
readonly data = queryResource<Data>(() => `/api/data/${this.id()}`, {
  pause: true,
});

// or drive it from any predicate / Signal<boolean>
readonly data = queryResource<Data>(() => `/api/data/${this.id()}`, {
  pause: this.minimized,
});
```

Same semantics as `ctx.paused` — value and request held, polling and focus/reconnect triggers stop, no refetch on resume unless the request changed. The two sources compose: either can pause the resource. To make every query in the app Activity-aware, set it once via `provideQueryResourceOptions({ pause: true })`. (Mutations never auto-pause — they're one-off commands; use `queue: true` for deferred execution instead.)

## Default options (`provideResourceOptions`)

Common options (`register`, `retry`, `circuitBreaker`, `triggerOnSameRequest`) can be defaulted app-wide, with a three-layer precedence — **per-call > type-specific provider > common provider**:

```typescript
providers: [
  // Layer 1 — applies to every resource kind.
  provideResourceOptions({ retry: { max: 2 }, register: 'indicator' }),
  // Layer 2 — queries only (inherits + overrides layer 1).
  provideQueryResourceOptions({ circuitBreaker: true }),
  // Layer 2 — mutations only.
  provideMutationResourceOptions({ register: false }),
];
```

Each accepts a value or a factory (`() => options`). A per-call option always wins — including opting out of a provider default with `register: false` — so you can make "all queries participate in transitions" the default and turn it off for the odd one.

## Composition (retry / refresh / keepPrevious)

The wrappers stack in a fixed order inside `queryResource`:

```
request -> stableRequest (network + circuit breaker gate)
        -> httpResource
        -> retryOnError    (retries on every failure up to `retry.max`)
        -> refreshOnInterval (re-runs every `refresh` ms)
        -> persistResourceValues (carries previous value/headers/status forward when `keepPrevious`)
```

Practical consequences:

- **`retry` and `refresh` are independent.** A retry exhaustion doesn't disable refresh; a successful refresh resets the retry counter for the next failure.
- **`keepPrevious` works alongside both.** While a retry or refresh is in flight, `value()` is the previous successful result, not `undefined`.
- **`keepPrevious` holds across a new request identity too**, and `defaultValue` does not interfere: the default is the hold's fallback (what `value()` reads before the first result), not Angular's. Without the hold, Angular yields the default in every gap, the next page included — which is why a table with `defaultValue: []` and `keepPrevious: true` keeps page 1 on screen while page 2 loads. A cached identity still serves from cache immediately.
- **Circuit breaker beats retry.** If the breaker opens during a retry sequence, the resource is disabled — no more retries until the breaker probes and closes.

## Testing

Testing code that uses `queryResource`/`mutationResource` comes down to two things: a deterministic cache and a way to feed mock HTTP responses.

### `provideMockQueryCache(options?)`

A real in-memory cache built for tests. Unlike `provideQueryCache()` it never touches IndexedDB or `BroadcastChannel`, and it disables the cleanup sweep interval — so it's safe under `vi.useFakeTimers()` / `jest.useFakeTimers()` and leaves no timers pinned between specs. It's a real cache (not a stub), so cache hits behave exactly as in production and you can assert against them.

```typescript
import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import {
  createCacheInterceptor,
  createDedupeRequestsInterceptor,
  provideMockQueryCache,
} from '@mmstack/resource';

beforeEach(() => {
  TestBed.configureTestingModule({
    providers: [
      provideMockQueryCache(),
      provideHttpClient(
        withInterceptors([
          createCacheInterceptor(),
          createDedupeRequestsInterceptor(),
          // your response-mocking interceptor (see below)
        ]),
      ),
    ],
  });
});
```

> A plain `queryResource` no longer requires any cache provider at all (the in-memory default applies), so `provideMockQueryCache()` is only needed when you want the deterministic, timer-free cache for asserting caching behavior.

### `provideMockResourceSensors(options?)`

Resources are disabled while the network is down, and `refresh.onFocus` refetches when the page becomes visible again. To drive that behavior in a test — instead of relying on the real `navigator.onLine` / `document.visibilityState` — provide controllable sensors. Pass your own writable signals to toggle state mid-test; omit them for a static online + visible environment.

```typescript
import { signal } from '@angular/core';
import { provideMockResourceSensors } from '@mmstack/resource';

const online = signal(true);

TestBed.configureTestingModule({
  providers: [provideMockResourceSensors({ networkStatus: online })],
});

// ...later in the test
online.set(false); // the resource sees the network drop and disables
```

### Mocking HTTP responses

For most tests — a cold cache or a resource that doesn't cache — Angular's standard `provideHttpClientTesting()` + `HttpTestingController` works out of the box, because a cache miss flows through the interceptor chain to the testing backend like any other request.

```typescript
import {
  provideHttpClient,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { HttpTestingController } from '@angular/common/http/testing';

const ctrl = TestBed.inject(HttpTestingController);
ctrl.expectOne('https://example.com/posts').flush([{ id: 1 }]);
```

When you specifically want to assert that a **cache hit short-circuits before the network**, `HttpTestingController` won't see the second request (that's the point). For those cases set the mock response on the request's `HttpContext` and read it from a tiny interceptor, which lets you count how many requests actually reached the network:

```typescript
import { HttpContextToken, type HttpInterceptorFn } from '@angular/common/http';
import { HttpResponse } from '@angular/common/http';
import { of } from 'rxjs';

const MOCK = new HttpContextToken<() => unknown>(() => () => null);

const mockInterceptor: HttpInterceptorFn = (req) =>
  of(new HttpResponse({ body: req.context.get(MOCK)(), status: 200 }));
```

Pass `context` on the request and reuse the same cache key (same URL) to observe the hit:

```typescript
queryResource(
  () => ({ url, context: new HttpContext().set(MOCK, () => ({ ok: true })) }),
  { cache: { staleTime: 10_000 } },
);
```

## Recipes

### Optimistic update with rollback

The Quick Start example covers this — `onMutate` returns the previous value as ctx, `onError` restores it. The key detail: read the previous value with `untracked()` so you don't create a spurious dependency.

### Invalidation after a mutation

Declarative — the common case:

```typescript
mutationResource((p: Post) => ({ url: '/posts', method: 'POST', body: p }), {
  invalidates: ['/posts'], // every cached entry under /posts, any method + params + subpaths + vary variants
});
```

Manual — for predicates the URL-prefix form can't express:

```typescript
const cache = injectQueryCache();
mutationResource(request, {
  onSuccess: () => {
    cache.invalidateUrlPrefix('/posts'); // matches auto-keys by URL, any method
    // or: cache.invalidateWhere((key) => key.includes('userId=42'));
  },
});
```

`invalidate(key)` drops a single entry, `invalidatePrefix(prefix)` drops every key starting with the prefix, and `invalidateWhere(predicate)` handles anything else. Both bulk variants return the number of entries removed.

### Refetch on tab focus / reconnect

```typescript
queryResource(() => ({ url: '/api/notifications' }), {
  refresh: { onFocus: true, onReconnect: true },
});
```

The user switches back to the tab (or the browser comes back online) → the resource refetches, unless it's disabled or paused. With `onReconnect`, the first request after the network returns goes to the server even when the cached entry is still fresh. Compose with an interval for "poll while visible, refresh immediately on return": `refresh: { interval: 60_000, onFocus: true }`.

### Prefetch on hover

```typescript
@Component({
  template: `
    <a
      (mouseenter)="posts.prefetch({ url: '/posts/' + id() })"
      [routerLink]="['/posts', id()]"
    >
      {{ title() }}
    </a>
  `,
})
export class PostLink {
  readonly id = input.required<number>();
  readonly title = input.required<string>();
  readonly posts = injectPostsResource();
}
```

`prefetch()` skips automatically on slow connections (`navigator.connection.saveData`, `effectiveType: '2g'`), so this is safe to wire up without conditional checks.

### Polling with backoff on error

```typescript
queryResource(() => ({ url: '/api/job-status' }), {
  refresh: 5_000,
  retry: { max: 3, backoff: 2_000 },
  circuitBreaker: { threshold: 5, timeout: 60_000 },
});
```

Five-second refresh; on failure, retry three times with exponential backoff starting at 2s; if five consecutive failures stack up, the circuit breaker pauses polling for a minute.

### Branching UI on `disabledReason`

```typescript
@Component({
  template: `
    @switch (posts.disabledReason()) {
      @case ('offline') {
        <p>You're offline. Cached posts shown below.</p>
      }
      @case ('circuit-open') {
        <p>The posts service is having trouble. Retrying soon…</p>
      }
      @default {
        <ul>
          @for (p of posts.value(); track p.id) {
            <li>{{ p.title }}</li>
          }
        </ul>
      }
    }
  `,
})
export class PostsList {
  readonly posts = injectPostsResource();
}
```

### Retry-aware logging vs user-facing errors

```typescript
queryResource(() => ({ url: '/api/data' }), {
  retry: 3,
  onError: (err, retryCount, isFinal) => {
    if (!isFinal) {
      // Per-attempt log, only useful in dev or for telemetry
      if (isDevMode()) console.warn(`Attempt ${retryCount + 1} failed`, err);
      return;
    }
    // Final failure (retries exhausted, or retry=0) — the "user needs to know" path
    toaster.error('Could not load data. Please try again.');
    Sentry.captureException(err);
  },
});
```

### Recovering a permanently-tripped circuit breaker

```typescript
const cb = createCircuitBreaker({
  shouldFailForever: (err) =>
    err instanceof HttpErrorResponse && err.status === 401,
});

// elsewhere, after re-auth:
authService.onRefresh(() => cb.hardReset());
```

### Reading the cache directly (e.g. in a guard)

```typescript
export const userGuard = () => {
  const cache = injectQueryCache<User>();
  const cached = cache.getUntracked('GET /me');
  if (cached) return true;
  return inject(Router).parseUrl('/login');
};
```

`getUntracked` reads without subscribing — important inside guards where reactivity could cause re-entrancy.
