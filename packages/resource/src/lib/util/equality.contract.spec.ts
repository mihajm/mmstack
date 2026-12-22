import {
  HttpContext,
  HttpContextToken,
  HttpHeaders,
  HttpParams,
  type HttpResourceRequest,
} from '@angular/common/http';
import fc from 'fast-check';
import { createEqualRequest } from './equality';
import { hashRequest } from './hash-request';

const T = new HttpContextToken<number>(() => 0);
const U = new HttpContextToken<number>(() => 0);
const ctx = (entries: [HttpContextToken<number>, number][]) =>
  entries.reduce((c, [k, v]) => c.set(k, v), new HttpContext());

type Req = Partial<HttpResourceRequest>;
const url = '/api';
const r = (extra: Req): Req => ({ url, ...extra });

const equalRequest = createEqualRequest();

const pairs: [string, Req, Req, boolean][] = [
  [
    'transferCache true vs object',
    r({ transferCache: true as never }),
    r({ transferCache: { includeHeaders: ['X'] } }),
    false,
  ],
  [
    'transferCache {} vs {}',
    r({ transferCache: {} }),
    r({ transferCache: {} }),
    true,
  ],
  [
    'transferCache {} vs includeHeaders',
    r({ transferCache: {} }),
    r({ transferCache: { includeHeaders: ['X'] } }),
    false,
  ],
  [
    'transferCache includeHeaders vs {}',
    r({ transferCache: { includeHeaders: ['X'] } }),
    r({ transferCache: {} }),
    false,
  ],
  [
    'transferCache header count',
    r({ transferCache: { includeHeaders: ['A', 'B'] } }),
    r({ transferCache: { includeHeaders: ['A'] } }),
    false,
  ],
  [
    'transferCache empty lists',
    r({ transferCache: { includeHeaders: [] } }),
    r({ transferCache: { includeHeaders: [] } }),
    true,
  ],
  [
    'transferCache one header differs',
    r({ transferCache: { includeHeaders: ['A', 'B'] } }),
    r({ transferCache: { includeHeaders: ['A', 'C'] } }),
    false,
  ],
  [
    'multi-value param gains a value',
    r({ params: { tags: ['a'] } }),
    r({ params: { tags: ['a', 'b'] } }),
    false,
  ],
  [
    'param array order',
    r({ params: { tags: ['a', 'b'] } }),
    r({ params: { tags: ['b', 'a'] } }),
    false,
  ],
  [
    'param array duplicates',
    r({ params: { tags: ['a', 'a', 'b'] } }),
    r({ params: { tags: ['a', 'b', 'b'] } }),
    false,
  ],
  [
    'HttpParams append differs',
    r({ params: new HttpParams().append('t', 'x').append('t', 'y') }),
    r({ params: new HttpParams().append('t', 'x').append('t', 'z') }),
    false,
  ],
  [
    'HttpHeaders append differs',
    r({ headers: new HttpHeaders().append('A', 'x').append('A', 'y') }),
    r({ headers: new HttpHeaders().append('A', 'x').append('A', 'z') }),
    false,
  ],
  ['params on one side', r({ params: { a: '1' } }), r({}), false],
  ['params on the other side', r({}), r({ params: { a: '1' } }), false],
  [
    'extra param key',
    r({ params: { a: '1' } }),
    r({ params: { a: '1', b: '2' } }),
    false,
  ],
  [
    'one of two params differs',
    r({ params: { a: '1', b: '2' } }),
    r({ params: { a: '1', b: '3' } }),
    false,
  ],
  [
    'one-element array vs HttpParams scalar',
    r({ params: { tags: ['a'] } }),
    r({ params: new HttpParams().set('tags', 'a') }),
    true,
  ],
  [
    'HttpParams scalar vs one-element array',
    r({ params: new HttpParams().set('tags', 'a') }),
    r({ params: { tags: ['a'] } }),
    true,
  ],
  ['body on one side', r({ body: { a: 1 } }), r({}), false],
  ['body undefined vs 0', r({}), r({ body: 0 }), false],
  ['body 0 vs false', r({ body: 0 }), r({ body: false }), false],
  ['body empty string vs undefined', r({ body: '' }), r({}), false],
  ['body null vs undefined', r({ body: null }), r({}), true],
  ['headers on one side', r({ headers: { A: 'x' } }), r({}), false],
  ['headers on the other side', r({}), r({ headers: { A: 'x' } }), false],
  [
    'extra header key',
    r({ headers: { A: 'x' } }),
    r({ headers: { A: 'x', B: 'y' } }),
    false,
  ],
  [
    'one of two headers differs',
    r({ headers: { A: 'x', B: 'y' } }),
    r({ headers: { A: 'x', B: 'z' } }),
    false,
  ],
  [
    'array header rebuilt',
    r({ headers: { Accept: ['a', 'b'] } }),
    r({ headers: { Accept: ['a', 'b'] } }),
    true,
  ],
  [
    'HttpHeaders scalar vs one-element array',
    r({ headers: new HttpHeaders().set('A', 'x') }),
    r({ headers: { A: ['x'] } }),
    true,
  ],
  ['context on one side', r({}), r({ context: ctx([[T, 1]]) }), false],
  [
    'single-token context rebuilt',
    r({ context: ctx([[T, 1]]) }),
    r({ context: ctx([[T, 1]]) }),
    true,
  ],
  [
    'two-token context rebuilt',
    r({
      context: ctx([
        [T, 1],
        [U, 2],
      ]),
    }),
    r({
      context: ctx([
        [T, 1],
        [U, 2],
      ]),
    }),
    true,
  ],
  [
    'two-token context, first token differs',
    r({
      context: ctx([
        [T, 2],
        [U, 2],
      ]),
    }),
    r({
      context: ctx([
        [T, 1],
        [U, 2],
      ]),
    }),
    false,
  ],
  [
    'extra context token',
    r({ context: ctx([[T, 1]]) }),
    r({
      context: ctx([
        [T, 1],
        [U, 2],
      ]),
    }),
    false,
  ],
  [
    'one of two tokens differs',
    r({
      context: ctx([
        [T, 1],
        [U, 2],
      ]),
    }),
    r({
      context: ctx([
        [T, 1],
        [U, 3],
      ]),
    }),
    false,
  ],
  [
    'empty contexts',
    r({ context: new HttpContext() }),
    r({ context: new HttpContext() }),
    true,
  ],
  [
    'reportProgress',
    r({ reportProgress: true }),
    r({ reportProgress: false }),
    false,
  ],
  ['timeout', r({ timeout: 1000 }), r({ timeout: 2000 }), false],
  [
    'credentials',
    r({ credentials: 'include' }),
    r({ credentials: 'omit' }),
    false,
  ],
  ['priority', r({ priority: 'high' }), r({ priority: 'low' }), false],
  ['mode', r({ mode: 'cors' }), r({ mode: 'no-cors' }), false],
  ['keepalive', r({ keepalive: true }), r({}), false],
  ['cache', r({ cache: 'no-store' }), r({ cache: 'default' }), false],
  ['redirect', r({ redirect: 'follow' }), r({ redirect: 'error' }), false],
  ['referrer', r({ referrer: 'a' }), r({ referrer: 'b' }), false],
  [
    'referrerPolicy',
    r({ referrerPolicy: 'no-referrer' }),
    r({ referrerPolicy: 'origin' }),
    false,
  ],
  [
    'integrity',
    r({ integrity: 'sha256-a' }),
    r({ integrity: 'sha256-b' }),
    false,
  ],
  [
    'every field equal',
    r({ timeout: 5, credentials: 'include', priority: 'high', mode: 'cors' }),
    r({ timeout: 5, credentials: 'include', priority: 'high', mode: 'cors' }),
    true,
  ],
];

const bytes = (...values: number[]) => new Uint8Array(values).buffer;
const form = (entries: [string, string | Blob][]) => {
  const data = new FormData();
  for (const [key, value] of entries) data.append(key, value);
  return data;
};
const post = (body: unknown): Req => r({ method: 'POST', body });

const blob = new Blob(['ab']);
const file = new File(['ab'], 'a.txt', { lastModified: 1 });
const upload = form([['file', file]]);

const bodyPairs: [string, unknown, unknown, boolean][] = [
  ['ArrayBuffers of one length, other bytes', bytes(1, 2), bytes(9, 9), false],
  ['ArrayBuffers of another length', bytes(1, 2), bytes(1, 2, 3), false],
  ['ArrayBuffers holding the same bytes', bytes(1, 2), bytes(1, 2), true],
  [
    'typed arrays of one length, other values',
    new Uint8Array([1, 2]),
    new Uint8Array([9, 9]),
    false,
  ],
  [
    'typed arrays holding the same values',
    new Uint16Array([1, 2]),
    new Uint16Array([1, 2]),
    true,
  ],
  [
    'a view over part of a buffer and the same bytes alone',
    new Uint8Array(bytes(0, 1, 2, 0), 1, 2),
    new Uint8Array([1, 2]),
    true,
  ],
  [
    'typed arrays of another kind over the same bytes',
    new Uint8Array([1, 0]),
    new Uint16Array(bytes(1, 0)),
    false,
  ],
  ['a typed array and its buffer', new Uint8Array([1, 2]), bytes(1, 2), false],
  [
    'Blobs of one size and type, other content',
    new Blob(['ab']),
    new Blob(['cd']),
    false,
  ],
  ['the same Blob', blob, blob, true],
  [
    'Files alike in everything but content',
    new File(['ab'], 'a.txt', { lastModified: 1 }),
    new File(['cd'], 'a.txt', { lastModified: 1 }),
    false,
  ],
  ['the same File', file, file, true],
  [
    'FormData holding other files',
    form([['file', new Blob(['ab'])]]),
    form([['file', new Blob(['cd'])]]),
    false,
  ],
  ['the same FormData holding a file', upload, upload, true],
  [
    'FormData of strings, other values',
    form([['a', '1']]),
    form([['a', '2']]),
    false,
  ],
  [
    'FormData of strings, same entries in another order',
    form([
      ['a', '1'],
      ['b', '2'],
    ]),
    form([
      ['b', '2'],
      ['a', '1'],
    ]),
    true,
  ],
  [
    'URLSearchParams with other values',
    new URLSearchParams('a=1'),
    new URLSearchParams('a=2'),
    false,
  ],
  [
    'URLSearchParams with the same pairs in another order',
    new URLSearchParams('a=1&b=2'),
    new URLSearchParams('b=2&a=1'),
    true,
  ],
  [
    'URLSearchParams and the same text',
    new URLSearchParams('a=1'),
    'a=1',
    false,
  ],
  ['a binary body and a plain one', bytes(), {}, false],
];

describe('createEqualRequest contract', () => {
  it.each(pairs)('%s', (_, a, b, expected) => {
    expect(equalRequest(a, b)).toBe(expected);
    expect(equalRequest(b, a)).toBe(expected);
  });

  it.each(bodyPairs)('bodies: %s', (_, a, b, expected) => {
    expect(equalRequest(post(a), post(b))).toBe(expected);
    expect(equalRequest(post(b), post(a))).toBe(expected);
  });

  it('calls two binary bodies equal only when they are one kind with the same bytes, and then they share a key', () => {
    const kinds = {
      buffer: (content: number[]) => bytes(...content),
      view: (content: number[]) => new Uint8Array(content),
      blob: (content: number[]) => new Blob([new Uint8Array(content)]),
      form: (content: number[]) =>
        form([['file', new Blob([new Uint8Array(content)])]]),
    };
    const sample = fc.record({
      kind: fc.constantFrom<keyof typeof kinds>(
        'buffer',
        'view',
        'blob',
        'form',
      ),
      content: fc.array(fc.integer({ min: 0, max: 2 }), { maxLength: 3 }),
    });
    fc.assert(
      fc.property(sample, sample, (a, b) => {
        const x = post(kinds[a.kind](a.content));
        const y = post(kinds[b.kind](b.content));
        if (!equalRequest(x, y)) return;
        expect(a).toEqual(b);
        expect(hashRequest(x as never)).toBe(hashRequest(y as never));
      }),
    );
  });

  it('agrees with hashRequest on params, bodies and methods', () => {
    const scalar = fc.oneof(
      fc.constantFrom('a', 'b', 'c'),
      fc.integer({ min: 0, max: 2 }),
    );
    const params = fc.dictionary(
      fc.constantFrom('x', 'y'),
      fc.oneof(
        scalar.map(String),
        fc.array(fc.constantFrom('a', 'b'), { minLength: 1, maxLength: 3 }),
      ),
    );
    const body = fc.oneof(
      fc.constant(undefined),
      fc.constant(0),
      fc.constant(false),
      fc.constant(''),
      fc.record({ n: scalar }),
    );
    const req = fc.record({
      url: fc.constantFrom('/a', '/b'),
      method: fc.constantFrom('GET', 'POST'),
      params,
      body,
    });
    fc.assert(
      fc.property(req, req, (a, b) => {
        const sameKey = hashRequest(a) === hashRequest(b);
        expect(equalRequest(a, b)).toBe(sameKey);
      }),
    );
  });
});
