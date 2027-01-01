import {
  computed,
  inject,
  Injector,
  isDevMode,
  isSignal,
  signal,
  untracked,
  type CreateSignalOptions,
  type Signal,
  type WritableSignal,
} from '@angular/core';
import {
  declareRecordOptions,
  isRecordedElsewhere,
  recordWrite,
  writeHoldOf,
} from '../concurrent/active-transaction';
import {
  declareWalked,
  STORE_ADDRESS,
  trackHookOf,
  type StoreAddress,
} from '../concurrent/journal-seam';
import { type FaceWrite } from '../concurrent/write-face';
import type { RecordOptions } from '../concurrent/transaction';
import { derived } from '../derived';
import { isMutable, mutable, type MutableSignal } from '../mutable';
import { toWritable } from '../to-writable';
import { createVivify, isIndexProp, type Vivify } from '../util';
import {
  inlineNameOf,
  IS_STORE,
  isStore,
  PROXY_CACHE_TOKEN,
  PROXY_CLEANUP_TOKEN,
  SCOPE_PARENT,
  SIGNAL_FN_PROP,
  STORE_KIND,
  STORE_NODE,
  STORE_SYNC_ROOTS,
  STORE_SHARED_GLOBALS,
  STORE_SHARED_OPTIONS,
  type ProxyCache,
  type ProxyCleanupRegistry,
  type StoreKind,
  type StoreNode,
} from './internals';
import { merge3 } from './fork-store';
import { markAsLeaf } from './leaf';
import { isOpaque } from './opaque';
import { asReadonlyStore } from './store-fns';
import {
  createFallbackOnChange,
  hasOwnKey,
  isRecord,
  isWritableSignal,
  resolveVivify,
} from './predicates';
import {
  type AnyRecord,
  type Key,
  type MutableSignalStore,
  type SignalStore,
  type Simplify,
  type WritableSignalStore,
} from './types';

export type toStoreOptions = {
  injector?: Injector;
  /**
   * Opt-in autovivification: when writing through a `null`/`undefined` path, create the
   * missing intermediate containers instead of dropping the write. Off by default.
   *
   * Levels whose current value is a known object/array re-vivify as that same shape — the
   * knowledge is captured when the path is first accessed and cached, so it holds even after
   * the value is later nulled. This option governs only genuinely-unknown (currently
   * `null`/`undefined`) levels: `'auto'` (an array for index keys, an object otherwise), an
   * explicit `'object'`/`'array'`, or a `() => container` factory. An explicit shape or factory
   * applies to the root container only (the factory returns the root's value); deeper unknown
   * levels infer their shape from the key, as `'auto'` does. A level nobody read or wrote while
   * it held a value is unknown too, so an earlier read can decide what a later write creates.
   * See {@link Vivify}.
   */
  vivify?: Vivify;
  /**
   * Performance opt-in: promise that no node ever switches between leaf and substore (i.e. no
   * unions mixing a primitive with an object/array). With this on, each node's leaf-ness is
   * resolved once on the first {@link isLeaf} probe and cached as a constant, skipping the
   * reactive `computed`. If a node's shape does change anyway, {@link isLeaf} keeps its first
   * answer. Off by default.
   */
  noUnionLeaves?: boolean;
  /**
   * @internal
   * Shared cleanup singletons, they get injected/passed automatically
   */
  [STORE_SHARED_GLOBALS]?: {
    cache: ProxyCache;
    registry: ProxyCleanupRegistry;
  };
  /** @internal Where a child node sits; set by its parent only. */
  [STORE_NODE]?: StoreNode;
  /** @internal What the document this one is a view of stands on. */
  [STORE_SYNC_ROOTS]?: readonly object[];
};

export type StoreOptions<T> = CreateSignalOptions<T> & toStoreOptions;

/** @internal The options a store hands on to its children; never a node's own place. */
type SharedStoreOptions = Required<
  Omit<toStoreOptions, typeof STORE_NODE | typeof STORE_SYNC_ROOTS>
>;

/**
 * @internal Reads (or lazily builds + caches) the child node proxy for `prop` on `target`,
 * holding it via a `WeakRef` and registering it for finalizer-driven cache pruning. The cache
 * is keyed per backing signal, so child identity is stable across repeat reads.
 */
function getCachedChild(
  target: object,
  prop: PropertyKey,
  build: () => Signal<any>,
  cache: ProxyCache,
  cleanupRegistry: ProxyCleanupRegistry,
): Signal<any> {
  let storeCache = cache.get(target);
  if (!storeCache) {
    storeCache = new Map();
    cache.set(target, storeCache);
  }

  const cachedRef = storeCache.get(prop);
  if (cachedRef) {
    const cached = cachedRef.deref();
    if (cached) return cached;
    storeCache.delete(prop);
    cleanupRegistry.unregister(cachedRef);
  }

  const proxy = build();
  const ref = new WeakRef(proxy);
  storeCache.set(prop, ref);
  cleanupRegistry.register(
    proxy,
    { targetRef: new WeakRef(target), prop },
    ref,
  );
  return proxy;
}

/**
 * @internal Every store node's call path. A signal read takes no arguments; the promise machinery
 * calls a `then` child as `then(resolve, reject)` when a store is awaited, so in dev mode that
 * shape fails loudly instead of leaving the promise pending forever.
 */
function callNode(target: any, thisArg: unknown, args: unknown[]): unknown {
  if (
    args.length >= 2 &&
    typeof args[0] === 'function' &&
    typeof args[1] === 'function' &&
    isDevMode()
  )
    throw new Error(
      '[@mmstack/primitives] a store was awaited (or passed to Promise.resolve or returned from an async function). A store node is a function-valued proxy and can look like a thenable; box it instead, e.g. `{ store }`.',
    );
  return Reflect.apply(target, thisArg, args);
}

/**
 * @internal Whether a mutable parent's child value must always re-notify: in-place mutation
 * keeps an object child's reference stable, so `Object.is` would swallow the change. Decided
 * per-VALUE (not snapshotted at build) so a union child that becomes an object later still
 * propagates parent-level mutations.
 */
function mutableChildEqual(a: unknown, b: unknown): boolean {
  if (typeof a === 'object' && a !== null) return false;
  return Object.is(a, b);
}

/**
 * @internal Builds the derived child signal for `prop` and wraps it as an array/object substore.
 * Both the read (`v?.[prop]`) and the write (`createFallbackOnChange` copies by the container's
 * LIVE shape) are shape-adaptive, so a child cached before an array↔record↔null union flip stays
 * correct after it. The only place a child node is constructed — shared by every container kind.
 */
function buildChildNode(
  target: WritableSignal<any> | MutableSignal<any>,
  prop: Key,
  isMutableSource: boolean,
  options: SharedStoreOptions,
  childOptions: SharedStoreOptions,
  node: StoreNode,
): Signal<any> {
  let vivifyFn = options.vivify === false ? createVivify(false) : undefined;
  const resolveVivifyFn = (sample: unknown) =>
    (vivifyFn ??= createVivify(resolveVivify(sample, options.vivify)));
  const lazyVivify = (value: any, key: PropertyKey) =>
    resolveVivifyFn(value)(value, key);

  const computation = derived(target, {
    from: (v: any) => {
      resolveVivifyFn(v);
      // `__proto__` is no store key: it reads nothing, never the prototype
      return prop === '__proto__' ? undefined : v?.[prop];
    },
    onChange: createFallbackOnChange(target, prop, lazyVivify, isMutableSource),
    equal: isMutableSource ? mutableChildEqual : undefined,
  });

  const proxy = toStore(computation, { ...childOptions, [STORE_NODE]: node });

  markAsLeaf(
    proxy,
    computation,
    options.vivify !== false,
    options.noUnionLeaves,
  );
  return proxy;
}

export function toStore<T extends AnyRecord>(
  source: MutableSignal<T>,
  options?: toStoreOptions,
): MutableSignalStore<T>;
export function toStore<T extends AnyRecord>(
  source: WritableSignal<T>,
  options?: toStoreOptions,
): WritableSignalStore<T>;
export function toStore<T extends AnyRecord>(
  source: Signal<T>,
  options?: toStoreOptions,
): SignalStore<T>;

/**
 * Converts a Signal into a deep-observable Store.
 * Accessing nested properties returns a derived Signal of that path.
 *
 * @remarks
 * A node's *container kind* (array / record / primitive) is tracked reactively via a per-node
 * `kind` computed, so the same proxy serves all three and a union node that flips between an
 * array and a record keeps working. Flips are route-forward: after a flip the node behaves as
 * its new kind on the next access, while child proxies cached under the old shape go stale and
 * are pruned by the GC.
 *
 * A store node is a function-valued proxy and `then` is an ordinary data key, so a node can look
 * like a thenable: `await`, `Promise.resolve` or an async return would call its `then` child and
 * never settle. Pass a store through a promise boxed, e.g. `{ store }`. In dev mode a node called
 * the way a promise calls `then` (two function arguments) throws an error saying so.
 *
 * @example
 * const state = store({ user: { name: 'John' } });
 * const nameSignal = state.user.name; // WritableSignal<string>
 */
export function toStore<T extends AnyRecord>(
  source: Signal<T> | WritableSignal<T> | MutableSignal<T>,
  {
    injector,
    vivify = false,
    noUnionLeaves = false,
    ...rest
  }: toStoreOptions = {},
): SignalStore<T> | WritableSignalStore<T> | MutableSignalStore<T> {
  if (isStore<T>(source)) return source;

  // injector is needed ONLY to resolve the two proxy-globals tokens; if a caller supplies the
  // globals directly (createStoreContext — the worker-side seam with no DI), skip inject entirely
  const sharedGlobals = rest[STORE_SHARED_GLOBALS];
  const hasSharedGlobals = !!(sharedGlobals?.cache && sharedGlobals?.registry);
  if (!injector && !hasSharedGlobals) injector = inject(Injector);

  const writableSource = isWritableSignal(source)
    ? source
    : toWritable(source, () => {
        // noop
      });

  const isWritableSource = isWritableSignal(source);

  const given = rest[STORE_NODE];
  const hook = given
    ? given.hook
    : isWritableSource
      ? trackHookOf(source)
      : undefined;
  // a root tracked by a journal is written on its raw signal: the hook runs once, at the node written
  const backing = (
    !given && hook ? hook.raw : writableSource
  ) as typeof writableSource;
  const node: StoreNode = given ?? {
    root: backing as WritableSignal<unknown>,
    path: [],
    hook,
    syncRoots: rest[STORE_SYNC_ROOTS] ?? [backing],
  };

  const isMutableSource = isWritableSource && isMutable(backing);
  if (!given && isWritableSource && !isMutableSource) declareWalked(backing);

  // The root records itself into an active transaction: child writes reach it through their
  // `derived` chain, and copy-on-write makes the pre-write root a plain reference, so abort
  // undoes this transaction's paths with a 3-way merge and keeps paths a later writer changed.
  // A mutable root is snapshotted instead (in-place writes defeat the merge).
  const recordsRoot = isWritableSource && !isRecordedElsewhere(backing);
  if (recordsRoot && !isMutableSource)
    declareRecordOptions(backing as WritableSignal<unknown>, {
      reconcile: merge3 as RecordOptions['reconcile'],
    });
  const writes = new Map<PropertyKey, unknown>();
  const writeMethod = (prop: PropertyKey, fn: (...args: any[]) => any) => {
    let w = writes.get(prop);
    if (w) return w;
    const recorded = recordsRoot
      ? (...args: any[]) => {
          recordWrite(backing as WritableSignal<unknown>);
          return fn(...args);
        }
      : fn;
    // looked up at each write: a sync may come after the store
    const inner = (...args: any[]) => {
      const hold = writeHoldOf(node.root);
      return hold
        ? hold.write(
            node.path,
            () => fn(...args),
            () => recorded(...args),
          )
        : recorded(...args);
    };
    const at = node.hook;
    w = at
      ? (...args: any[]) => {
          at.before(node.path, prop as FaceWrite);
          let landed = false;
          try {
            const out = inner(...args);
            landed = true;
            return out;
          } finally {
            at.after(landed);
          }
        }
      : inner;
    writes.set(prop, w);
    return w;
  };
  let address: StoreAddress | undefined;

  const kind = computed<'array' | 'record' | 'primitive'>(() => {
    const v = source();
    if (Array.isArray(v) && !isOpaque(v)) return 'array';
    if (isRecord(v)) return 'record';
    return 'primitive';
  });

  const STORE_OPTIONS: SharedStoreOptions = {
    // may be undefined in worker/DI-less mode; unused downstream once globals are resolved
    // (children thread the resolved globals via STORE_SHARED_OPTIONS, derived needs no injector)
    injector: injector as Injector,
    vivify,
    noUnionLeaves,
    [STORE_SHARED_GLOBALS]: {
      // the `injector!` reads run only when a global is absent
      cache: sharedGlobals?.cache ?? injector!.get(PROXY_CACHE_TOKEN),
      registry: sharedGlobals?.registry ?? injector!.get(PROXY_CLEANUP_TOKEN),
    },
  };

  // an explicit shape or factory is for this node's own container; deeper levels infer by key
  const CHILD_OPTIONS: SharedStoreOptions =
    vivify === false || vivify === 'auto'
      ? STORE_OPTIONS
      : { ...STORE_OPTIONS, vivify: 'auto' };

  // built lazily so non-array nodes never allocate it
  let length: Signal<number> | undefined;
  const arrayLength = () =>
    (length ??= computed(() => {
      const v = source();
      return Array.isArray(v) ? v.length : 0;
    }));

  // a store on a tracked form and one on its raw signal never share children
  const cacheKey: object = !given && hook ? source : backing;

  const s = new Proxy(backing, {
    apply: callNode,
    has(target: any, prop) {
      if (prop === 'asReadonlyStore') return true;
      if (typeof prop === 'string' && SIGNAL_FN_PROP.has(prop))
        return typeof target[prop] === 'function';
      const v = untracked(source) as any;
      if (untracked(kind) === 'array') {
        if (prop === 'length') return true;
        if (isIndexProp(prop)) {
          const idx = +prop;
          return idx >= 0 && idx < v.length;
        }
      }
      // nullish/primitive node values are routinely descended with vivify on or probed
      // with `in` (e.g. isMutable) — `in` must not throw
      return v == null || (typeof v !== 'object' && typeof v !== 'function')
        ? false
        : Reflect.has(v, prop);
    },
    ownKeys() {
      const v = untracked(source) as any;
      if (untracked(kind) === 'array') {
        const len = v.length;
        const arr = new Array(len + 1);
        for (let i = 0; i < len; i++) arr[i] = String(i);
        arr[len] = 'length';
        return arr;
      }
      if (!isRecord(v)) return [];
      return Reflect.ownKeys(v);
    },
    getPrototypeOf() {
      if (untracked(kind) === 'array') return Array.prototype;
      const v = untracked(source) as any;
      return v == null ? Object.prototype : Object.getPrototypeOf(v);
    },
    getOwnPropertyDescriptor(_, prop) {
      const v = untracked(source) as any;
      if (untracked(kind) === 'array') {
        // like a native array, `length` is an own key but not enumerable
        if (prop === 'length') return { enumerable: false, configurable: true };
        if (typeof prop === 'string' && !isNaN(+prop) && +prop < v.length)
          return { enumerable: true, configurable: true };
        return;
      }
      if (!isRecord(v) || !(prop in v)) return;
      return { enumerable: true, configurable: true };
    },
    get(target: any, key, receiver) {
      const prop = inlineNameOf(key);
      if (typeof prop === 'symbol') {
        if (prop === IS_STORE) return true;
        if (prop === STORE_KIND)
          return isMutableSource
            ? 'mutable'
            : isWritableSource
              ? 'writable'
              : 'readonly';
        if (prop === STORE_SHARED_OPTIONS) return STORE_OPTIONS;
        if (prop === STORE_SYNC_ROOTS) return node.syncRoots;
        if (prop === STORE_ADDRESS)
          return (address ??= {
            root: node.root,
            path: node.path,
            source: backing as WritableSignal<unknown>,
          });
      }

      if (prop === 'asReadonlyStore')
        return () => {
          if (!isWritableSource) return s;
          return untracked(() =>
            toStore(source.asReadonly(), {
              injector,
              vivify,
              noUnionLeaves,
              [STORE_SHARED_GLOBALS]: STORE_OPTIONS[STORE_SHARED_GLOBALS],
              [STORE_SYNC_ROOTS]: node.syncRoots,
            }),
          );
        };

      if (
        isWritableSource &&
        (prop === 'set' ||
          prop === 'update' ||
          prop === 'mutate' ||
          prop === 'inline') &&
        typeof target[prop] === 'function'
      )
        return writeMethod(prop, target[prop]);

      if (
        (typeof prop === 'symbol' && prop !== Symbol.iterator) ||
        (typeof prop === 'string' && SIGNAL_FN_PROP.has(prop))
      )
        return target[prop];

      const child = (key: Key) =>
        getCachedChild(
          cacheKey,
          prop,
          () =>
            buildChildNode(
              target,
              key,
              isMutableSource,
              STORE_OPTIONS,
              CHILD_OPTIONS,
              {
                root: node.root,
                path: [...node.path, key],
                hook: node.hook,
                syncRoots: node.syncRoots,
              },
            ),
          STORE_OPTIONS[STORE_SHARED_GLOBALS].cache,
          STORE_OPTIONS[STORE_SHARED_GLOBALS].registry,
        );

      let k: 'array' | 'record' | 'primitive';
      try {
        k = untracked(kind);
      } catch (cause) {
        if (typeof prop === 'string')
          return child(isIndexProp(prop) ? +prop : prop);
        throw cause;
      }

      if (k === 'array') {
        if (prop === 'length') return arrayLength();
        if (prop === Symbol.iterator)
          return function* () {
            const len = arrayLength();
            for (let i = 0; i < len(); i++) yield receiver[i];
          };
      }

      if (k === 'array' && !isIndexProp(prop))
        return Reflect.get(target, prop, receiver);

      return child(k === 'array' ? +(prop as string) : (prop as Key));
    },
  });

  return s;
}

type ScopeKind = 'mutable' | 'writable' | 'readonly';

/**
 * @internal
 * Backs `extendStore(...)`. Builds a scoped overlay over `parent`: the local layer (the seed
 * plus any keys created later) is its own signal and `parent` is its own signal, so the getter
 * routes each key by consulting BOTH — local first, then parent, else local (so a write to an
 * as-yet-unknown key lands locally). Inherited keys return the parent's own sub-store (shared
 * identity + two-way), while local keys never propagate upward. A merged `computed` is derived
 * only for whole-object reads / `has` / iteration — never for routing.
 */
function scopedStore(
  parent: SignalStore<AnyRecord>,
  seed: AnyRecord | Signal<AnyRecord>,
  kind: ScopeKind,
  options: SharedStoreOptions,
): SignalStore<AnyRecord> {
  const local = isSignal(seed)
    ? toStore(seed as Signal<AnyRecord>, options)
    : kind === 'mutable'
      ? mutableStore(seed, options)
      : kind === 'readonly'
        ? asReadonlyStore(store(seed, options))
        : store(seed, options);

  const syncRoots = (): readonly object[] =>
    [parent, local].flatMap((layer) => (layer as any)[STORE_SYNC_ROOTS]);

  const localValue = () => untracked(local) as object;
  const parentValue = () => untracked(parent) as object;

  const view = computed(() => ({
    ...parent(),
    ...local(),
  }));

  const splitSet = (next: AnyRecord) => {
    const lv = localValue();
    const pv = parentValue();
    for (const key of Reflect.ownKeys(next)) {
      const layer = hasOwnKey(lv, key)
        ? local
        : hasOwnKey(pv, key)
          ? parent
          : local;
      (layer as WritableSignalStore<AnyRecord>)[key as string].set(
        next[key as string],
      );
    }
  };

  const base = toWritable(
    view,
    kind === 'readonly' ? () => undefined : splitSet,
    undefined,
    {
      pure: false,
    },
  ) as MutableSignal<AnyRecord>;

  if (kind === 'mutable') {
    base.mutate = (updater: (v: any) => any) =>
      splitSet(updater(untracked(view)));
    base.inline = (updater: (v: any) => void) =>
      base.mutate((prev: any) => {
        updater(prev);
        return prev;
      });
  }

  const scope: any = new Proxy(base, {
    apply: callNode,
    get(target, key) {
      const prop = inlineNameOf(key);
      if (typeof prop === 'symbol') {
        if (prop === IS_STORE) return true;
        if (prop === STORE_KIND) return kind;
        if (prop === SCOPE_PARENT) return parent;
        if (prop === STORE_SHARED_OPTIONS) return options;
        if (prop === STORE_SYNC_ROOTS) return syncRoots();
      }
      if (prop === 'asReadonlyStore')
        return () =>
          toStore(
            computed(() => ({ ...parent(), ...local() })),
            { ...options, [STORE_SYNC_ROOTS]: syncRoots() },
          );
      if (typeof prop === 'symbol' || SIGNAL_FN_PROP.has(prop))
        return target[prop as keyof typeof target];

      // Route by consulting both signals: local first, then parent, else local (new → local).
      if (hasOwnKey(localValue(), prop)) return local[prop];
      if (hasOwnKey(parentValue(), prop)) return parent[prop];
      return local[prop];
    },
    has(_, prop) {
      return hasOwnKey(localValue(), prop) || hasOwnKey(parentValue(), prop);
    },
    ownKeys() {
      return Reflect.ownKeys(untracked(view));
    },
    getOwnPropertyDescriptor(_, prop) {
      if (hasOwnKey(localValue(), prop) || hasOwnKey(parentValue(), prop))
        return { enumerable: true, configurable: true };
      return undefined;
    },
    getPrototypeOf() {
      return Object.prototype;
    },
  });

  return scope;
}

/** @internal Reads a store's writability brand, falling back to signal inspection if unbranded. */
function storeKind(s: any): StoreKind {
  return (
    (s[STORE_KIND] as StoreKind | undefined) ??
    (isWritableSignal(s) ? (isMutable(s) ? 'mutable' : 'writable') : 'readonly')
  );
}

export type ExtendStoreOptions = Omit<
  toStoreOptions,
  | 'vivify'
  | 'noUnionLeaves'
  | typeof STORE_SHARED_GLOBALS
  | typeof STORE_NODE
  | typeof STORE_SYNC_ROOTS
>;

export function extendStore<T extends AnyRecord, L extends AnyRecord>(
  store: MutableSignalStore<T>,
  source: MutableSignal<L> | L,
  options?: ExtendStoreOptions,
): MutableSignalStore<Simplify<Omit<NonNullable<T>, keyof L> & L>>;
export function extendStore<T extends AnyRecord, L extends AnyRecord>(
  store: WritableSignalStore<T>,
  source: WritableSignal<L> | L,
  options?: ExtendStoreOptions,
): WritableSignalStore<Simplify<Omit<NonNullable<T>, keyof L> & L>>;
export function extendStore<T extends AnyRecord, L extends AnyRecord>(
  store: SignalStore<T>,
  source: Signal<L> | L,
  options?: ExtendStoreOptions,
): SignalStore<Simplify<Omit<NonNullable<T>, keyof L> & L>>;

/**
 * Extends a store with extra keys via a scoped overlay, returning a new store that reads through
 * to the parent for inherited keys (shared identity + two-way) while holding the new keys locally.
 *
 * The typesafe successor to the deprecated `store.extend(...)` method — moving it off the proxy
 * frees the `extend` key for use as a normal record key. Writability (readonly/writable/mutable)
 * is inherited from `store`.
 *
 * @example
 * const base = store({ count: 0 });
 * const scoped = extendStore(base, { label: 'live' });
 * scoped.count.set(1); // writes through to base
 * scoped.label.set('x'); // stays local
 */
export function extendStore(
  store: SignalStore<AnyRecord>,
  source: AnyRecord | Signal<AnyRecord>,
  options?: ExtendStoreOptions,
): SignalStore<AnyRecord> {
  const opt: SharedStoreOptions = {
    ...(store as any)[STORE_SHARED_OPTIONS],
    ...options,
  };

  return scopedStore(store, source, storeKind(store), opt);
}

/**
 * Creates a WritableSignalStore from a value.
 * @see {@link toStore}
 */
export function store<T extends AnyRecord>(
  value: T,
  opt?: CreateSignalOptions<T> & {
    injector?: Injector;
    /**
     * Opt-in autovivification: when writing through a `null`/`undefined` path, create the
     * missing intermediate containers instead of dropping the write. Off by default.
     *
     * Levels whose current value is a known object/array re-vivify as that same shape — the
     * knowledge is captured when the path is first accessed and cached, so it holds even after
     * the value is later nulled. This option governs only genuinely-unknown (currently
     * `null`/`undefined`) levels: `'auto'` (an array for index keys, an object otherwise), an
     * explicit `'object'`/`'array'`, or a `() => container` factory. An explicit shape or factory
     * applies to the root container only (the factory returns the root's value); deeper unknown
     * levels infer their shape from the key, as `'auto'` does. A level nobody read or wrote while
     * it held a value is unknown too, so an earlier read can decide what a later write creates.
     * See {@link Vivify}.
     */
    vivify?: Vivify;
    /**
     * Performance opt-in: promise that no node ever switches between leaf and substore (i.e. no
     * unions mixing a primitive with an object/array). With this on, each node's leaf-ness is
     * resolved once on the first {@link isLeaf} probe and cached as a constant, skipping the
     * reactive `computed`. If a node's shape does change anyway, {@link isLeaf} keeps its first
     * answer. Off by default.
     */
    noUnionLeaves?: boolean;
  },
): WritableSignalStore<T> {
  return toStore(signal(value, opt), {
    vivify: false,
    noUnionLeaves: false,
    ...opt,
  });
}

/**
 * Creates a MutableSignalStore from a value.
 * @see {@link toStore}
 */
export function mutableStore<T extends AnyRecord>(
  value: T,
  opt?: CreateSignalOptions<T> & {
    injector?: Injector;
    /**
     * Opt-in autovivification: when writing through a `null`/`undefined` path, create the
     * missing intermediate containers instead of dropping the write. Off by default.
     *
     * Levels whose current value is a known object/array re-vivify as that same shape — the
     * knowledge is captured when the path is first accessed and cached, so it holds even after
     * the value is later nulled. This option governs only genuinely-unknown (currently
     * `null`/`undefined`) levels: `'auto'` (an array for index keys, an object otherwise), an
     * explicit `'object'`/`'array'`, or a `() => container` factory. An explicit shape or factory
     * applies to the root container only (the factory returns the root's value); deeper unknown
     * levels infer their shape from the key, as `'auto'` does. A level nobody read or wrote while
     * it held a value is unknown too, so an earlier read can decide what a later write creates.
     * See {@link Vivify}.
     */
    vivify?: Vivify;
    /**
     * Performance opt-in: promise that no node ever switches between leaf and substore (i.e. no
     * unions mixing a primitive with an object/array). With this on, each node's leaf-ness is
     * resolved once on the first {@link isLeaf} probe and cached as a constant, skipping the
     * reactive `computed`. If a node's shape does change anyway, {@link isLeaf} keeps its first
     * answer. Off by default.
     */
    noUnionLeaves?: boolean;
  },
): MutableSignalStore<T> {
  return toStore(mutable(value, opt), {
    vivify: false,
    noUnionLeaves: false,
    ...opt,
  });
}

/**
 * Builds a DI-less store context — the shared proxy-cache and cleanup registry that {@link toStore}
 * normally resolves from the injector — so a `store`/`toStore`/`opLog` graph can run with NO Angular
 * injection context. Spread the result into the options:
 *
 * ```ts
 * import { microtaskOpLogDriver } from '@mmstack/worker/host';
 * const ctx = createStoreContext();
 * const s = store({ todos: [] }, ctx);
 * const log = opLog(s, { driver: microtaskOpLogDriver(), origin: 'worker' }); // no injector anywhere
 * ```
 *
 * **This is a worker-only fallback — do NOT use it on the main thread.** DI is the default and
 * correct path in an app: the injector scopes the proxy-cache/cleanup singletons per app instance,
 * which on the SERVER keeps one request's store identity from bleeding into another's (the exact
 * hazard a module-scope singleton would reintroduce). A Web Worker is safe because it is a single
 * store graph per thread and never runs during SSR (spawn is a `PLATFORM_ID === 'server'` no-op),
 * so there is no cross-request scope to contaminate. Never hoist a `createStoreContext()` to module
 * scope on a shared/main thread.
 *
 * **Share ONE context across every store in a worker** — the same way `providedIn: 'root'` shares
 * one cache across all of an app's stores. `@mmstack/worker/host` memoizes this per worker
 * (`workerStoreContext()`); reach for `createStoreContext()` directly only in a bare
 * (non-worker-host) DI-less setup, and hold the single instance yourself.
 */
export function createStoreContext(): toStoreOptions {
  const cache: ProxyCache = new WeakMap();
  const registry: ProxyCleanupRegistry = new FinalizationRegistry(
    ({ targetRef, prop }) => {
      const target = targetRef.deref();
      if (!target) return;
      const entry = cache.get(target);
      if (entry) entry.delete(prop);
    },
  );
  return { [STORE_SHARED_GLOBALS]: { cache, registry } };
}
