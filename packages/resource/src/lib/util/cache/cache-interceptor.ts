import {
  HttpContext,
  HttpContextToken,
  HttpErrorResponse,
  type HttpEvent,
  type HttpHandlerFn,
  type HttpInterceptorFn,
  type HttpRequest,
  HttpResponse,
} from '@angular/common/http';
import { inject, PLATFORM_ID } from '@angular/core';
import { catchError, map, type Observable, of, throwError } from 'rxjs';
import { hashRequest, hasOpaqueBody } from '../hash-request';
import { sharePending } from '../share-pending';
import { injectQueryCache } from './cache';

type CacheEntryOptions = {
  key?: string;
  ttl?: number;
  staleTime?: number;
  cache: boolean;
  bustBrowserCache?: boolean;
  ignoreCacheControl?: boolean;
  parse?: (val: unknown) => unknown;
  persist?: boolean;
  skipTabSync?: boolean;
  /** One-shot: the first request carrying it goes to the network even when the entry is fresh. */
  bypassFresh?: { used: boolean };
};

const CACHE_CONTEXT = new HttpContextToken<CacheEntryOptions>(() => ({
  cache: false,
}));

export function setCacheContext(
  ctx = new HttpContext(),
  opt: Omit<CacheEntryOptions, 'cache' | 'key'> & {
    key: Required<CacheEntryOptions>['key'];
  },
) {
  return ctx.set(CACHE_CONTEXT, { ...opt, cache: true });
}

function getCacheContext(ctx: HttpContext): CacheEntryOptions {
  return ctx.get(CACHE_CONTEXT);
}

type ResolvedCacheControl = {
  noStore: boolean;
  noCache: boolean;
  mustRevalidate: boolean;
  immutable: boolean;
  /** `Cache-Control: private` — cacheable in memory, but must never be persisted. */
  isPrivate: boolean;
  maxAge: number | null;
  staleWhileRevalidate: number | null;
};

function parseCacheControlHeader(
  req: HttpResponse<unknown> | HttpErrorResponse,
): ResolvedCacheControl {
  const header = req.headers.get('Cache-Control');

  const directives: ResolvedCacheControl = {
    noStore: false,
    noCache: false,
    mustRevalidate: false,
    immutable: false,
    isPrivate: false,
    maxAge: null,
    staleWhileRevalidate: null,
  };

  if (!header) return directives;

  const parts = header.split(',');

  for (const part of parts) {
    const [unparsedKey, value] = part.trim().split('=');
    const key = unparsedKey.trim().toLowerCase();

    switch (key) {
      case 'no-store':
        directives.noStore = true;
        break;
      case 'no-cache':
        directives.noCache = true;
        break;
      // s-maxage and proxy-revalidate address shared caches only (RFC 9111); this cache is private
      case 'must-revalidate':
        directives.mustRevalidate = true;
        break;
      case 'immutable':
        directives.immutable = true;
        break;
      case 'private':
        directives.isPrivate = true;
        break;
      case 'max-age': {
        if (!value) break;
        const parsedValue = parseInt(value, 10);
        if (!isNaN(parsedValue)) directives.maxAge = parsedValue;
        break;
      }

      case 'stale-while-revalidate': {
        if (!value) break;
        const parsedValue = parseInt(value, 10);
        if (!isNaN(parsedValue)) directives.staleWhileRevalidate = parsedValue;
        break;
      }
    }
  }

  if (directives.noStore)
    return {
      noStore: true,
      noCache: false,
      mustRevalidate: false,
      immutable: false,
      isPrivate: directives.isPrivate,
      maxAge: null,
      staleWhileRevalidate: null,
    };

  if (directives.immutable)
    return {
      ...directives,
      maxAge: null,
    };

  return directives;
}

function resolveTimings(
  cacheControl: ResolvedCacheControl,
  optStaleTime?: number,
  optTTL?: number,
): { staleTime?: number; ttl?: number } {
  let staleTime = optStaleTime;
  let ttl = optTTL;

  if (cacheControl.immutable)
    return {
      staleTime: Infinity,
      ttl: Infinity,
    };

  if (cacheControl.maxAge !== null) {
    staleTime = cacheControl.maxAge * 1000;
    if (cacheControl.staleWhileRevalidate !== null) {
      ttl = staleTime + cacheControl.staleWhileRevalidate * 1000;
    } else if (ttl !== undefined) {
      ttl = Math.max(ttl, staleTime);
    }
  } else if (cacheControl.staleWhileRevalidate !== null) {
    staleTime = 0;
    ttl = cacheControl.staleWhileRevalidate * 1000;
  }

  if (cacheControl.noCache || cacheControl.mustRevalidate) staleTime = 0;

  if (
    cacheControl.maxAge === null &&
    ttl !== undefined &&
    staleTime !== undefined &&
    ttl < staleTime
  ) {
    staleTime = ttl;
  }

  return { staleTime, ttl };
}

/**
 * Creates an `HttpInterceptorFn` that implements caching for HTTP requests. This interceptor
 * checks for a caching configuration in the request's `HttpContext` (internally set by the queryResource).
 * If caching is enabled, it attempts to retrieve responses from the cache. If a cached response
 * is found and is not stale, it's returned directly.  If the cached response is stale, it's returned,
 * and a background revalidation request is made.  If no cached response is found, the request
 * is made to the server, and the response is cached according to the configured TTL and staleness.
 * The interceptor also respects `Cache-Control` headers from the server.
 *
 * Cache-enabled requests are single-flighted per cache key: N concurrent consumers of
 * the same missing/stale entry share ONE network request. Non-cached requests are not
 * touched — pair with `createDedupeRequestsInterceptor` to coalesce those as well.
 *
 * A request whose body is binary (`Blob`/`File`, `ArrayBuffer`, a typed array, or a `FormData`
 * holding one) is never cached: its key covers the body's size and type, not its content.
 *
 * @param allowedMethods - An array of HTTP methods for which caching should be enabled.
 *                        Defaults to `['GET', 'HEAD', 'OPTIONS', 'QUERY']`.
 *
 * @returns An `HttpInterceptorFn` that implements the caching logic.
 *
 * @example
 * // In your app.config.ts or module providers:
 *
 * import { provideHttpClient, withInterceptors } from '@angular/common/http';
 * import { createCacheInterceptor } from '@mmstack/resource';
 *
 * export const appConfig: ApplicationConfig = {
 *   providers: [
 *     provideHttpClient(withInterceptors([createCacheInterceptor()])),
 *     // ... other providers
 *   ],
 * };
 */
export function createCacheInterceptor(
  allowedMethods = ['GET', 'HEAD', 'OPTIONS', 'QUERY'],
): HttpInterceptorFn {
  const CACHE_METHODS = new Set<string>(allowedMethods);

  const inFlight = new Map<string, Observable<HttpEvent<unknown>>>();

  return (
    req: HttpRequest<unknown>,
    next: HttpHandlerFn,
  ): Observable<HttpEvent<unknown>> => {
    if (inject(PLATFORM_ID) === 'server') return next(req);

    const cache = injectQueryCache();

    if (!CACHE_METHODS.has(req.method)) return next(req);
    const opt = getCacheContext(req.context);

    if (!opt.cache) return next(req);
    if (hasOpaqueBody(req.body)) return next(req);

    const key = opt.key ?? hashRequest(req);
    const entry = cache.getUntracked(key);

    const bypass = !!opt.bypassFresh && !opt.bypassFresh.used;
    if (opt.bypassFresh) opt.bypassFresh.used = true;

    if (entry && !entry.isStale && !bypass) return of(entry.value);

    return sharePending(inFlight, key, () => {
      const eTag = entry?.value.headers.get('ETag');
      const lastModified = entry?.value.headers.get('Last-Modified');

      if (eTag) {
        req = req.clone({ setHeaders: { 'If-None-Match': eTag } });
      }

      if (lastModified) {
        req = req.clone({ setHeaders: { 'If-Modified-Since': lastModified } });
      }

      if (opt.bustBrowserCache) {
        req = req.clone({
          setParams: { _cb: Date.now().toString() },
        });
      }

      const broadcast = !opt.skipTabSync;

      const revalidated = (
        cached: HttpResponse<unknown>,
        res: HttpResponse<unknown> | HttpErrorResponse,
      ) => {
        const live = cache.getUntracked(key);

        if (!live) return cached;

        if (live.value !== cached) return live.value;

        const cacheControl = parseCacheControlHeader(res);
        const { staleTime, ttl } = opt.ignoreCacheControl
          ? opt
          : resolveTimings(cacheControl, opt.staleTime, opt.ttl);
        const persist =
          (opt.persist ?? false) &&
          (opt.ignoreCacheControl || !cacheControl.isPrivate);

        cache.store(key, cached, staleTime, ttl, persist, broadcast);
        return cached;
      };

      return next(req).pipe(
        map((event) => {
          if (!(event instanceof HttpResponse)) return event;

          if (event.status === 304 && entry)
            return revalidated(entry.value, event);

          if (!event.ok) return event;

          const parsed = opt.parse
            ? new HttpResponse({
                body: opt.parse(event.body),
                headers: event.headers,
                status: event.status,
                url: event.url ?? undefined,
              })
            : event;

          const cacheControl = parseCacheControlHeader(event);
          if (!cacheControl.noStore || opt.ignoreCacheControl) {
            const { staleTime, ttl } = opt.ignoreCacheControl
              ? opt
              : resolveTimings(cacheControl, opt.staleTime, opt.ttl);

            if (ttl !== 0) {
              const persist =
                (opt.persist ?? false) &&
                (opt.ignoreCacheControl || !cacheControl.isPrivate);

              cache.store(key, parsed, staleTime, ttl, persist, broadcast);
            }
          }

          return parsed;
        }),
        catchError((err: unknown) => {
          if (err instanceof HttpErrorResponse && err.status === 304 && entry)
            return of(revalidated(entry.value, err));
          return throwError(() => err);
        }),
      );
    });
  };
}
