import {
  HttpContext,
  type HttpEvent,
  type HttpHandlerFn,
  HttpHeaders,
  HttpRequest,
  HttpResponse,
} from '@angular/common/http';
import { Observable, of, Subject } from 'rxjs';
import {
  createDedupeRequestsInterceptor,
  noDedupe,
} from './dedupe-interceptor';

describe('dedupe-interceptor', () => {
  describe('noDedupe', () => {
    it('should set NO_DEDUPE token on context', () => {
      const ctx = noDedupe();
      expect(ctx).toBeInstanceOf(HttpContext);
    });

    it('should modify an existing context', () => {
      const ctx = new HttpContext();
      const result = noDedupe(ctx);
      expect(result).toBe(ctx);
    });
  });

  describe('createDedupeRequestsInterceptor', () => {
    it('should pass through non-deduped methods (POST), even when they overlap', () => {
      let callCount = 0;
      const interceptor = createDedupeRequestsInterceptor();
      const mockNext: HttpHandlerFn = () => {
        callCount++;
        return new Subject<HttpEvent<unknown>>();
      };

      const req = new HttpRequest('POST', '/api/data', { payload: true });
      interceptor(req, mockNext).subscribe();
      interceptor(req, mockNext).subscribe();
      expect(callCount).toBe(2);
    });

    it.each(['GET', 'DELETE', 'HEAD', 'OPTIONS', 'QUERY'])(
      'dedupes overlapping %s requests by default',
      (method) => {
        let callCount = 0;
        const interceptor = createDedupeRequestsInterceptor();
        const mockNext: HttpHandlerFn = () => {
          callCount++;
          return new Subject<HttpEvent<unknown>>();
        };
        const req = new HttpRequest(method as 'GET', '/api/data');
        interceptor(req, mockNext).subscribe();
        interceptor(req, mockNext).subscribe();
        expect(callCount).toBe(1);
      },
    );

    it('keys QUERY requests by body: same body dedupes, a different body does not', () => {
      let callCount = 0;
      const interceptor = createDedupeRequestsInterceptor();
      const mockNext: HttpHandlerFn = () => {
        callCount++;
        return new Subject<HttpEvent<unknown>>();
      };
      const query = (body: unknown) =>
        new HttpRequest('QUERY' as 'POST', '/api/search', body);
      interceptor(query({ q: 'a' }), mockNext).subscribe();
      interceptor(query({ q: 'a' }), mockNext).subscribe();
      expect(callCount).toBe(1);
      interceptor(query({ q: 'b' }), mockNext).subscribe();
      expect(callCount).toBe(2);
    });

    it('keys a request with a body by its content type: one body under two types is sent twice', () => {
      let callCount = 0;
      const interceptor = createDedupeRequestsInterceptor();
      const mockNext: HttpHandlerFn = () => {
        callCount++;
        return new Subject<HttpEvent<unknown>>();
      };
      const query = (type: string) =>
        new HttpRequest('QUERY' as 'POST', '/api/search', 'a=1', {
          headers: new HttpHeaders({ 'Content-Type': type }),
        });
      interceptor(query('application/sql'), mockNext).subscribe();
      interceptor(query('application/sql'), mockNext).subscribe();
      expect(callCount).toBe(1);
      interceptor(
        query('application/x-www-form-urlencoded'),
        mockNext,
      ).subscribe();
      expect(callCount).toBe(2);
    });

    it('does not dedupe requests with a binary body under the default key: same size, different content', () => {
      let callCount = 0;
      const interceptor = createDedupeRequestsInterceptor();
      const mockNext: HttpHandlerFn = () => {
        callCount++;
        return new Subject<HttpEvent<unknown>>();
      };
      const query = (body: unknown) =>
        new HttpRequest('QUERY' as 'POST', '/api/search', body);
      interceptor(query(new Uint8Array([1, 2])), mockNext).subscribe();
      interceptor(query(new Uint8Array([3, 4])), mockNext).subscribe();
      interceptor(query(new Blob(['ab'])), mockNext).subscribe();
      interceptor(query(new Blob(['cd'])), mockNext).subscribe();
      expect(callCount).toBe(4);
    });

    it('a custom key function decides for binary bodies itself', () => {
      let callCount = 0;
      const interceptor = createDedupeRequestsInterceptor(
        ['QUERY'],
        (req) => req.url,
      );
      const mockNext: HttpHandlerFn = () => {
        callCount++;
        return new Subject<HttpEvent<unknown>>();
      };
      const query = (body: unknown) =>
        new HttpRequest('QUERY' as 'POST', '/api/search', body);
      interceptor(query(new Uint8Array([1, 2])), mockNext).subscribe();
      interceptor(query(new Uint8Array([3, 4])), mockNext).subscribe();
      expect(callCount).toBe(1);
    });

    it('should dedupe identical GET requests that are in-flight', () => {
      let callCount = 0;
      const subject = new Subject<HttpEvent<unknown>>();
      const interceptor = createDedupeRequestsInterceptor();
      const mockNext: HttpHandlerFn = () => {
        callCount++;
        return subject.asObservable();
      };

      const req = new HttpRequest('GET', '/api/users');

      const results: HttpEvent<unknown>[] = [];
      interceptor(req, mockNext).subscribe((r) => results.push(r));
      interceptor(req, mockNext).subscribe((r) => results.push(r));

      expect(callCount).toBe(1);

      const response = new HttpResponse({ status: 200, body: 'ok' });
      subject.next(response);
      subject.complete();

      expect(results.length).toBe(2);
      expect(results[0]).toBe(results[1]);
    });

    it('should not dedupe when noDedupe context is set', () => {
      let callCount = 0;
      const interceptor = createDedupeRequestsInterceptor();
      const mockNext: HttpHandlerFn = () => {
        callCount++;
        return new Subject<HttpEvent<unknown>>();
      };

      const ctx = noDedupe();
      const req = new HttpRequest('GET', '/api/users', { context: ctx });

      interceptor(req, mockNext).subscribe();
      interceptor(req, mockNext).subscribe();

      expect(callCount).toBe(2);
    });

    it('should clean up in-flight entry after completion', () => {
      let callCount = 0;
      const interceptor = createDedupeRequestsInterceptor();
      const mockNext: HttpHandlerFn = () => {
        callCount++;
        return of(new HttpResponse({ status: 200 }));
      };

      const req = new HttpRequest('GET', '/api/users');

      interceptor(req, mockNext).subscribe();
      expect(callCount).toBe(1);

      interceptor(req, mockNext).subscribe();
      expect(callCount).toBe(2);
    });

    it('should not dedupe GET and DELETE to the same URL together', () => {
      const subject = new Subject<HttpEvent<unknown>>();
      let calls = 0;
      const interceptor = createDedupeRequestsInterceptor();
      const mockNext: HttpHandlerFn = () => {
        calls++;
        return subject.asObservable();
      };

      interceptor(new HttpRequest('GET', '/api/users'), mockNext).subscribe();
      interceptor(
        new HttpRequest('DELETE', '/api/users'),
        mockNext,
      ).subscribe();

      expect(calls).toBe(2);
    });

    it('should not dedupe requests differing only in body', () => {
      const subject = new Subject<HttpEvent<unknown>>();
      let calls = 0;
      const interceptor = createDedupeRequestsInterceptor(['POST']);
      const mockNext: HttpHandlerFn = () => {
        calls++;
        return subject.asObservable();
      };

      interceptor(
        new HttpRequest('POST', '/api/x', { id: 1 }),
        mockNext,
      ).subscribe();
      interceptor(
        new HttpRequest('POST', '/api/x', { id: 2 }),
        mockNext,
      ).subscribe();

      expect(calls).toBe(2);
    });

    it('should cancel the in-flight request and clear the dedupe entry when all subscribers unsubscribe before completion', () => {
      let callCount = 0;
      let teardownCount = 0;
      const interceptor = createDedupeRequestsInterceptor();
      const mockNext: HttpHandlerFn = () =>
        new Observable<HttpEvent<unknown>>(() => {
          callCount++;
          return () => {
            teardownCount++;
          };
        });

      const req = new HttpRequest('GET', '/api/users');

      const sub1 = interceptor(req, mockNext).subscribe();
      const sub2 = interceptor(req, mockNext).subscribe();
      expect(callCount).toBe(1);

      sub1.unsubscribe();
      sub2.unsubscribe();
      expect(teardownCount).toBe(1);

      interceptor(req, mockNext).subscribe();
      expect(callCount).toBe(2);
    });

    it('should honor a custom keyFn override', () => {
      const subject = new Subject<HttpEvent<unknown>>();
      let calls = 0;
      const interceptor = createDedupeRequestsInterceptor(
        ['GET', 'POST'],
        () => 'shared',
      );
      const mockNext: HttpHandlerFn = () => {
        calls++;
        return subject.asObservable();
      };

      interceptor(new HttpRequest('GET', '/api/a'), mockNext).subscribe();
      interceptor(
        new HttpRequest('POST', '/api/b', { x: 1 }),
        mockNext,
      ).subscribe();

      expect(calls).toBe(1);
    });

    it('should allow custom allowed methods', () => {
      const subject = new Subject<HttpEvent<unknown>>();
      let postCalls = 0;
      const postInterceptor = createDedupeRequestsInterceptor(['POST']);

      const postNext: HttpHandlerFn = () => {
        postCalls++;
        return subject.asObservable();
      };

      const postReq = new HttpRequest('POST', '/api/data', null);

      postInterceptor(postReq, postNext).subscribe();
      postInterceptor(postReq, postNext).subscribe();
      expect(postCalls).toBe(1);

      subject.next(new HttpResponse({ status: 200 }));
      subject.complete();

      let getCalls = 0;
      const getNext: HttpHandlerFn = () => {
        getCalls++;
        return of(new HttpResponse({ status: 200 }));
      };
      const getReq = new HttpRequest('GET', '/api/data');

      postInterceptor(getReq, getNext).subscribe();
      postInterceptor(getReq, getNext).subscribe();
      expect(getCalls).toBe(2);
    });
  });
});
