import { HttpHeaders } from '@angular/common/http';
import { hashRequest } from './hash-request';
import { hash } from './hash-unknown';

const url = '/api/x';

describe('hashRequest vary partitioning', () => {
  it('partitions on an HttpHeaders instance', () => {
    const key = (v: string) =>
      hashRequest({ url, headers: new HttpHeaders({ Authorization: v }) }, [
        'Authorization',
      ]);
    expect(key('a')).not.toBe(key('b'));
    expect(key('a')).toBe(key('a'));
  });

  it('an absent header on an HttpHeaders instance partitions without throwing', () => {
    const absent = () =>
      hashRequest({ url, headers: new HttpHeaders() }, ['X-Tenant']);
    expect(absent).not.toThrow();
    expect(absent()).not.toBe(
      hashRequest({ url, headers: new HttpHeaders({ 'X-Tenant': 't' }) }, [
        'X-Tenant',
      ]),
    );
  });

  it('multi-valued headers do not collide with their concatenation', () => {
    const joined = hashRequest({ url, headers: { 'X-T': 'ab' } }, ['X-T']);
    expect(
      hashRequest({ url, headers: { 'X-T': ['a', 'b'] } }, ['X-T']),
    ).not.toBe(joined);
    expect(
      hashRequest(
        {
          url,
          headers: new HttpHeaders().append('X-T', 'a').append('X-T', 'b'),
        },
        ['X-T'],
      ),
    ).not.toBe(joined);
  });

  it('reads the named header, not the first one', () => {
    const key = (auth: string) =>
      hashRequest(
        { url, headers: { 'X-Other': 'same', Authorization: auth } },
        ['Authorization'],
      );
    expect(key('a')).not.toBe(key('b'));
  });
});

describe('hashRequest bodies', () => {
  it('FormData keys are independent of insertion order when values repeat', () => {
    const a = new FormData();
    a.set('a', 'x');
    a.set('b', 'x');
    const b = new FormData();
    b.set('b', 'x');
    b.set('a', 'x');
    expect(hashRequest({ url, method: 'POST', body: a })).toBe(
      hashRequest({ url, method: 'POST', body: b }),
    );
  });

  it('URLSearchParams bodies with different values get different keys', () => {
    expect(
      hashRequest({ url, method: 'POST', body: new URLSearchParams('a=1') }),
    ).not.toBe(
      hashRequest({ url, method: 'POST', body: new URLSearchParams('a=2') }),
    );
  });
});

describe('hashRequest content type', () => {
  const query = (type?: string | HttpHeaders, body: unknown = 'a=1') =>
    hashRequest({
      url,
      method: 'QUERY',
      body,
      headers:
        type === undefined || type instanceof HttpHeaders
          ? type
          : { 'Content-Type': type },
    });

  it('one body under two content types gets two keys', () => {
    expect(query('application/sql')).not.toBe(
      query('application/x-www-form-urlencoded'),
    );
    expect(query('application/sql')).not.toBe(query());
  });

  it('one body under one content type gets one key, however the header is given', () => {
    const key = query('application/sql');
    expect(query('application/sql')).toBe(key);
    expect(query(new HttpHeaders({ 'content-type': 'application/sql' }))).toBe(
      key,
    );
    expect(
      hashRequest({
        url,
        method: 'QUERY',
        body: 'a=1',
        headers: { 'CONTENT-TYPE': 'application/sql', 'X-Other': '1' },
      }),
    ).toBe(key);
  });

  it('keeps the content type apart from the body and from a vary header', () => {
    expect(query('a', 'b')).not.toBe(query('b', 'a'));
    expect(query('application/sql')).not.toBe(
      hashRequest(
        {
          url,
          method: 'QUERY',
          body: 'a=1',
          headers: { 'X-T': 'application/sql' },
        },
        ['X-T'],
      ),
    );
  });

  it('a body with no content type header keeps the key it had', () => {
    expect(query()).toBe(hashRequest({ url, method: 'QUERY', body: 'a=1' }));
    expect(query(new HttpHeaders({ Accept: 'text/plain' }))).toBe(query());
  });

  it('a request with no body ignores the header', () => {
    const plain = hashRequest({ url });
    expect(
      hashRequest({ url, headers: { 'Content-Type': 'application/json' } }),
    ).toBe(plain);
    expect(
      hashRequest({
        url,
        body: null,
        headers: { 'Content-Type': 'application/json' },
      }),
    ).toBe(plain);
  });
});

describe('hash of Maps and Sets', () => {
  it('a Map with structurally equal keys hashes the same in any insertion order', () => {
    const a = new Map<unknown, string>([
      [{ a: 1 }, 'x'],
      [{ a: 1 }, 'y'],
    ]);
    const b = new Map<unknown, string>([
      [{ a: 1 }, 'y'],
      [{ a: 1 }, 'x'],
    ]);
    expect(hash(a)).toBe(hash(b));
  });

  it('Maps with different values still hash differently', () => {
    expect(hash(new Map([['k', 1]]))).not.toBe(hash(new Map([['k', 2]])));
  });
});
