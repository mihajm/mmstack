import {
  HttpHeaders,
  HttpParams,
  type HttpRequest,
  type HttpResourceRequest,
} from '@angular/common/http';
import { isDevMode } from '@angular/core';
import { hash } from './hash-unknown';

type HashableRequest = {
  method?: string;
  url: string;
  responseType?: string;
  params?: HttpResourceRequest['params'] | HttpRequest<unknown>['params'];
  body?: unknown;
  headers?: HttpResourceRequest['headers'] | HttpRequest<unknown>['headers'];
};

/**
 * Top-level field separator for auto-generated cache keys. ASCII Unit Separator
 * (`\x1f`) is deliberately content-rare: it never occurs in HTTP method tokens,
 * URLs, or `encodeURIComponent`/digest output (params, vary headers, body hash),
 * so the structural layout stays unambiguous even when a custom `cache.hash`
 * *prepends* a namespace with ordinary chars (e.g. `tenant:${hashRequest(req)}`).
 * Survives `JSON.stringify` (IndexedDB persistence) and `structuredClone`
 * (cross-tab broadcast) intact.
 */
export const KEY_DELIMITER = '\x1f';

/**
 * Recovers the URL portion of an auto-generated cache key — the segment between
 * the 1st and 2nd {@link KEY_DELIMITER} (the key shape is
 * `method␟url␟responseType[␟…]`). Returns `null` when the key has no delimiter
 * (e.g. produced by a custom `hash` that doesn't follow this shape).
 *
 * A namespace prepended with non-delimiter chars collapses into segment 0
 * (`tenant:GET`), so the URL remains segment 1 — method-agnostic and
 * namespacing-tolerant by construction.
 */
export function extractUrlFromKey(key: string): string | null {
  const start = key.indexOf(KEY_DELIMITER);
  if (start === -1) return null;
  const end = key.indexOf(KEY_DELIMITER, start + 1);
  return end === -1 ? key.slice(start + 1) : key.slice(start + 1, end);
}

/**
 * @internal
 * One-way ~64-bit digest from two independent FNV-1a passes. Used for header VALUES in
 * cache keys: keys are persisted (IndexedDB) and broadcast cross-tab, so raw values
 * (auth tokens!) must never appear in them. A single 32-bit digest's 2^-32 collision
 * chance is too thin at a security boundary — two colliding tokens would serve one
 * user's cached data under another user's key; 64 bits puts collisions out of reach.
 * High-entropy secrets are not recoverable from the digest.
 */
function digestHeaderValue(value: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0xcbf29ce4;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ c, 0x01000197);
  }
  return (
    (h1 >>> 0).toString(16).padStart(8, '0') +
    (h2 >>> 0).toString(16).padStart(8, '0')
  );
}

function readHeader(
  headers: HashableRequest['headers'],
  name: string,
): string | null {
  if (!headers) return null;
  if (headers instanceof HttpHeaders) {
    const all = headers.getAll(name);
    return all && all.length ? all.join(',') : null;
  }
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== lower) continue;
    const value = (headers as Record<string, unknown>)[key];
    if (value == null) return null;
    return Array.isArray(value) ? value.join(',') : String(value);
  }
  return null;
}

const SAFE_RAW_HEADERS = new Set([
  'accept',
  'accept-language',
  'content-language',
  'content-type',
]);

const UNSAFE_HEADER_MESSAGES = new Map<string, string>([
  [
    'cookie',
    "[@mmstack/resource]: varyHeaders includes 'cookie'. Browser-attached cookies never appear on the request object (so this usually partitions nothing), and manually-set cookie values often rotate per-request (shredding the hit rate). The header IS still honored (digested) — but prefer varying on a stable identity/tenant header (e.g. an 'x-identity' carrying the user's id).",
  ],
  [
    'set-cookie',
    "[@mmstack/resource]: varyHeaders includes 'set-cookie'. Browser-attached cookies never appear on the request object (so this usually partitions nothing), and manually-set cookie values often rotate per-request (shredding the hit rate). The header IS still honored (digested) — but prefer varying on a stable identity/tenant header (e.g. an 'x-identity' carrying the user's id).",
  ],
  [
    'authorization',
    "[@mmstack/resource]: varyHeaders includes 'Authorization'. If your token rotates frequently (e.g., short-lived JWTs), this will cause 100% cache churn on refresh. Consider adding a namespace prefix with the users sub, not using it as a cache-key or using a custom 'cache.hash' function with a stable session/user ID instead.",
  ],
  [
    'x-request-id',
    "[@mmstack/resource]: varyHeaders includes 'X-Request-ID'. This header is often set to a unique value per-request, which will cause 100% cache churn. Consider removing it from varyHeaders or using a custom 'cache.hash' function that ignores it.",
  ],
  [
    'x-correlation-id',
    "[@mmstack/resource]: varyHeaders includes 'X-Correlation-ID'. This header is often set to a unique value per-request, which will cause 100% cache churn. Consider removing it from varyHeaders or using a custom 'cache.hash' function that ignores it.",
  ],
  [
    'if-none-match',
    "[@mmstack/resource]: varyHeaders includes 'If-None-Match'. This header contains ETags that change whenever the server's resource version changes, which will cause cache misses on every update. Consider removing it from varyHeaders or using a custom 'cache.hash' function that ignores it.",
  ],
  [
    'if-modified-since',
    "[@mmstack/resource]: varyHeaders includes 'If-Modified-Since'. This header contains timestamps that change whenever the server's resource version changes, which will cause cache misses on every update. Consider removing it from varyHeaders or using a custom 'cache.hash' function that ignores it.",
  ],
]);

function normalizeVaryHeaders(
  headers: HashableRequest['headers'],
  names: readonly string[],
): string {
  const isDev = isDevMode();
  return names
    .map((n) => n.toLowerCase())
    .toSorted()
    .map((name) => {
      if (isDev) {
        const warning = UNSAFE_HEADER_MESSAGES.get(name);
        if (warning) console.warn(warning);
      }

      const value = readHeader(headers, name);
      if (value === null) return `${name}=`;

      return SAFE_RAW_HEADERS.has(name)
        ? `${name}=${encodeURIComponent(value)}`
        : `${name}=${digestHeaderValue(value)}`;
    })
    .join('&');
}

function normalizeParams(
  params: NonNullable<HashableRequest['params']>,
): string {
  const p =
    params instanceof HttpParams
      ? params
      : new HttpParams({ fromObject: params });

  return p
    .keys()
    .toSorted()
    .map((key) => {
      const encodedKey = encodeURIComponent(key);
      return (p.getAll(key) ?? [])
        .map((v) => `${encodedKey}=${encodeURIComponent(v)}`)
        .join('&');
    })
    .join('&');
}

// the content type says how the server reads a body, so one body under two types is two requests
function bodyContentType(headers: HashableRequest['headers']): string {
  const value = readHeader(headers, 'content-type');
  return value === null
    ? ''
    : `${KEY_DELIMITER}type(${encodeURIComponent(value)})`;
}

/** @internal */
export function hashBody(body: unknown): string {
  // File extends Blob — check File first
  if (typeof File !== 'undefined' && body instanceof File) {
    return `File:${body.name}:${body.type}:${body.size}:${body.lastModified}`;
  }

  if (typeof Blob !== 'undefined' && body instanceof Blob) {
    return `Blob:${body.type}:${body.size}`;
  }

  if (typeof FormData !== 'undefined' && body instanceof FormData) {
    const entries: [string, string][] = [];
    body.forEach((value, key) => {
      entries.push([key, hashBody(value)]);
    });
    entries.sort(
      ([ak, av], [bk, bv]) => ak.localeCompare(bk) || av.localeCompare(bv),
    );
    return `FormData:${entries.map(([k, v]) => `${k}=${v}`).join('&')}`;
  }

  if (
    typeof URLSearchParams !== 'undefined' &&
    body instanceof URLSearchParams
  ) {
    const sp = new URLSearchParams(body);
    sp.sort();
    return `URLSearchParams:${sp.toString()}`;
  }

  if (body instanceof ArrayBuffer) {
    return `ArrayBuffer:${body.byteLength}`;
  }

  if (ArrayBuffer.isView(body)) {
    return `${body.constructor.name}:${body.byteLength}`;
  }

  return hash(body);
}

/**
 * True for a body {@link hashRequest} tells apart by size and type only, never by content:
 * `Blob`/`File`, `ArrayBuffer`, typed arrays, and a `FormData` holding any of them. Two such
 * bodies can share a key, so a response must not be shared on it.
 */
export function hasOpaqueBody(body: unknown): boolean {
  if (typeof Blob !== 'undefined' && body instanceof Blob) return true;
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return true;
  if (typeof FormData !== 'undefined' && body instanceof FormData) {
    let opaque = false;
    body.forEach((value) => {
      if (typeof value !== 'string') opaque = true;
    });
    return opaque;
  }
  return false;
}

/**
 * Builds a stable cache/dedupe key from an HTTP request shape (accepts both
 * `HttpRequest` and `HttpResourceRequest`).
 *
 * Key composition: `${method}␟${url}␟${responseType}[␟${params}][␟${body}[␟${type}]][␟${vary}]`,
 * where `␟` is {@link KEY_DELIMITER} (ASCII Unit Separator) — a content-rare top-level
 * separator. Sub-fields inside `params`/`vary` keep their own `&`/`=` delimiters.
 * - `method` defaults to `'GET'`, `responseType` to `'json'` (Angular defaults).
 * - Query params are sorted alphabetically and URL-encoded for stability.
 * - Body hashing handles `File`/`Blob`/`FormData`/`URLSearchParams`/`ArrayBuffer`
 *   and typed arrays explicitly; everything else flows through key-sorted
 *   `JSON.stringify` via `hash()`.
 * - A request with a body and a `Content-Type` header set on it carries that header as
 *   `type(...)`: the same body under another content type is another request. A request
 *   with no body ignores the header.
 * - `varyHeaders` (opt-in) mixes the named request headers into the key so responses
 *   that differ per header (e.g. `Authorization` → per-user, `Accept-Language`) get
 *   separate entries. Known-safe content-negotiation headers (`Accept`,
 *   `Accept-Language`, `Content-Language`, `Content-Type`) embed their value raw for
 *   readable keys; all other header VALUES are one-way digested, never embedded raw —
 *   keys are persisted to IndexedDB and broadcast across tabs.
 */
export function hashRequest(
  req: HashableRequest,
  varyHeaders?: readonly string[],
): string {
  const method = req.method ?? 'GET';
  const responseType = req.responseType ?? 'json';
  const base = `${method}${KEY_DELIMITER}${req.url}${KEY_DELIMITER}${responseType}`;

  const params = req.params
    ? `${KEY_DELIMITER}${normalizeParams(req.params)}`
    : '';
  const body =
    req.body != null
      ? `${KEY_DELIMITER}${hashBody(req.body)}${bodyContentType(req.headers)}`
      : '';
  const vary = varyHeaders?.length
    ? `${KEY_DELIMITER}vary(${normalizeVaryHeaders(req.headers, varyHeaders)})`
    : '';

  return base + params + body + vary;
}
