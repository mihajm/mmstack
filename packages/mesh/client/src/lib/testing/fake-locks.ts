export const LOCK = (key: string) => `@mmstack/mesh:outbox:${key}`;

type Callback = (lock: unknown) => unknown;
type Result = { readonly ok: boolean; readonly value: unknown };

type Req = {
  readonly n: number;
  readonly name: string;
  readonly ifAvailable: boolean;
  readonly callback: Callback;
  readonly resolve: (v: unknown) => void;
  readonly reject: (e: unknown) => void;
  /** What the callback's promise settled to; the request's promise settles to it. */
  result: Result | null;
};

export type Heard = 'grant' | 'not' | 'settle' | 'fail';
export type FakeLockEvent =
  | { readonly k: 'request'; readonly n: number; readonly ifAvailable: boolean }
  | { readonly k: 'grant' | 'not' | 'queue' | 'fail'; readonly n: number }
  | { readonly k: 'hear'; readonly n: number; readonly what: Heard }
  | { readonly k: 'letgo' | 'free'; readonly n: number }
  | { readonly k: 'mark'; readonly label: string };

type Hearing = {
  readonly r: Req;
  readonly what: Heard;
  readonly err?: unknown;
};

type Name = { holder: Req | null; lettingGo: boolean; readonly queue: Req[] };

/**
 * An in-process Web Locks manager in small, for exclusive requests on a name, following the
 * measured browser behavior. It JUDGES requests in the order they were made: an `ifAvailable`
 * request is granted only when nothing is held and nothing is queued, else refused (its callback
 * gets `null`) and never queued; a queued request joins the queue at its judgment and is granted
 * when it is first and nothing is held. The page HEARS each judgment later (the callback runs
 * then). A holder lets go when its callback's promise settles; the manager FREES the lock later
 * and judges the queue then; the request's promise SETTLES after the freeing (a refused one after
 * its callback's promise settled), heard later still.
 *
 * Automatic (the default): every moment happens by itself, a judgment and a hearing a microtask
 * later, a freeing a task later, as a browser does. Manual: the test steps each moment with
 * `judge`, `hear`, `free` and `settle`, and reads `state`. `signal`, `steal` and `shared` throw.
 * `tab()` gives another manager object over the same locks: a page that uses it is another tab.
 */
export function installFakeLocks(opts: { readonly manual?: boolean } = {}) {
  const manual = opts.manual ?? false;
  const names = new Map<string, Name>();
  const pending: Req[] = [];
  const hearings: Hearing[] = [];
  const freeing: Req[] = [];
  const events: FakeLockEvent[] = [];
  let failNext: 'throw' | 'reject' | null = null;
  const failing = new Set<Req>();
  let made = 0;
  let granted = 0;

  const nameOf = (name: string) => {
    let x = names.get(name);
    if (!x)
      names.set(name, (x = { holder: null, lettingGo: false, queue: [] }));
    return x;
  };
  const later = (f: () => void) => {
    if (!manual) queueMicrotask(f);
  };

  const heard = (r: Req, what: Heard, err?: unknown) => {
    hearings.push({ r, what, err });
    later(() => hearOne(r.n, what));
  };
  const grantTo = (x: Name, r: Req) => {
    x.holder = r;
    granted++;
    events.push({ k: 'grant', n: r.n });
    heard(r, 'grant');
  };
  const judgeQueue = (x: Name) => {
    const head = x.queue.shift();
    if (head) grantTo(x, head);
  };

  const judge = () => {
    for (const x of names.values()) if (!x.holder) judgeQueue(x);
    for (const r of pending.splice(0)) {
      const x = nameOf(r.name);
      if (failing.delete(r)) {
        events.push({ k: 'fail', n: r.n });
        heard(r, 'fail', new DOMException('broken', 'InvalidStateError'));
      } else if (!r.ifAvailable) {
        x.queue.push(r);
        events.push({ k: 'queue', n: r.n });
        if (!x.holder) judgeQueue(x);
      } else if (!x.holder && x.queue.length === 0) grantTo(x, r);
      else {
        events.push({ k: 'not', n: r.n });
        heard(r, 'not');
      }
    }
  };

  // the page's own act: the callback's promise settled
  const finish = (r: Req, result: Result, held: boolean) => {
    r.result = result;
    if (!held) return heard(r, 'settle');
    const x = nameOf(r.name);
    x.lettingGo = true;
    freeing.push(r);
    events.push({ k: 'letgo', n: r.n });
    if (!manual) setTimeout(() => free(r.n), 0);
  };
  const call = (r: Req, lock: unknown) => {
    let out: unknown;
    try {
      out = r.callback(lock);
    } catch (e) {
      return finish(r, { ok: false, value: e }, lock !== null);
    }
    Promise.resolve(out).then(
      (value) => finish(r, { ok: true, value }, lock !== null),
      (value) => finish(r, { ok: false, value }, lock !== null),
    );
  };

  const hearOne = (n?: number, what?: Heard): boolean => {
    const at = hearings.findIndex(
      (h) =>
        (n === undefined || h.r.n === n) &&
        (what === undefined || h.what === what),
    );
    if (at < 0) return false;
    const [h] = hearings.splice(at, 1);
    const r = h.r;
    events.push({ k: 'hear', n: r.n, what: h.what });
    if (h.what === 'grant') call(r, { name: r.name, mode: 'exclusive' });
    else if (h.what === 'not') call(r, null);
    else if (h.what === 'fail') r.reject(h.err);
    else if (r.result?.ok) r.resolve(r.result.value);
    else r.reject(r.result?.value);
    return true;
  };

  const free = (n?: number): boolean => {
    const at = freeing.findIndex((r) => n === undefined || r.n === n);
    if (at < 0) return false;
    const [r] = freeing.splice(at, 1);
    const x = nameOf(r.name);
    x.holder = null;
    x.lettingGo = false;
    events.push({ k: 'free', n: r.n });
    heard(r, 'settle');
    judgeQueue(x);
    return true;
  };

  const request = (
    name: string,
    optionsOrCallback: unknown,
    maybeCallback?: Callback,
  ): Promise<unknown> => {
    const options = (
      typeof optionsOrCallback === 'function' ? {} : optionsOrCallback
    ) as {
      mode?: string;
      signal?: unknown;
      ifAvailable?: boolean;
      steal?: boolean;
    };
    const callback = (
      typeof optionsOrCallback === 'function'
        ? optionsOrCallback
        : maybeCallback
    ) as Callback;
    if (options?.signal !== undefined)
      throw new Error('fake locks: a request with a signal (not supported)');
    if (options?.steal) throw new Error('fake locks: steal (not supported)');
    if ((options?.mode ?? 'exclusive') !== 'exclusive')
      throw new Error('fake locks: a shared request (not supported)');
    const fail = failNext;
    failNext = null;
    if (fail === 'throw') throw new DOMException('broken', 'InvalidStateError');
    const n = ++made;
    events.push({ k: 'request', n, ifAvailable: !!options?.ifAvailable });
    return new Promise<unknown>((resolve, reject) => {
      const r: Req = {
        n,
        name,
        ifAvailable: !!options?.ifAvailable,
        callback,
        resolve,
        reject,
        result: null,
      };
      if (fail === 'reject') failing.add(r);
      pending.push(r);
      later(judge);
    });
  };

  const tab = () => ({ request });
  const nav = globalThis.navigator as unknown as { locks?: unknown };
  const prev = Object.getOwnPropertyDescriptor(nav, 'locks');
  const main = tab();
  const install = (m: unknown) =>
    Object.defineProperty(nav, 'locks', { value: m, configurable: true });
  install(main);

  const heldNames = (): string[] =>
    [...names].filter(([, x]) => x.holder).map(([name]) => name);

  return {
    /** The names with a holder (a lock let go is held until the manager frees it). */
    held: {
      has: (name: string) => !!names.get(name)?.holder,
      get size() {
        return heldNames().length;
      },
    },
    /** The current holders of `name`, by mode. */
    holders: (name: string): readonly 'exclusive'[] =>
      names.get(name)?.holder ? ['exclusive'] : [],
    requests: () => made,
    grants: () => granted,
    request,
    /** The manager object of this page; `tab()` makes another, for another tab. */
    main,
    tab,
    /** Runs `f` with `m` as `navigator.locks`, then puts the page's own back. */
    as: <T>(m: unknown, f: () => T): T => {
      install(m);
      try {
        return f();
      } finally {
        install(main);
      }
    },
    /** The next request throws in `request()`, or its promise rejects before any callback runs. */
    breakNext: (how: 'throw' | 'reject') => void (failNext = how),
    events,
    mark: (label: string) => void events.push({ k: 'mark', label }),
    judge,
    hear: (n?: number, what?: 'grant' | 'not' | 'fail') => hearOne(n, what),
    settle: (n?: number) => hearOne(n, 'settle'),
    free,
    state: (name: string) => {
      const x = names.get(name);
      return {
        held: x?.holder?.n ?? null,
        lettingGo: x?.lettingGo ?? false,
        queued: x?.queue.map((r) => r.n) ?? [],
        unjudged: pending.filter((r) => r.name === name).map((r) => r.n),
        unheard: hearings
          .filter((h) => h.r.name === name)
          .map((h) => ({ n: h.r.n, what: h.what })),
      };
    },
    restore: () => {
      if (prev) Object.defineProperty(nav, 'locks', prev);
      else delete nav.locks;
    },
  };
}
