import {
  inject,
  InjectionToken,
  type Signal,
  type WritableSignal,
} from '@angular/core';
import { type TrackHook } from '../concurrent/journal-seam';
import { type Key, type SignalStore } from './types';

export const IS_STORE = Symbol('@mmstack/primitives::store/IS_STORE');
export const SCOPE_PARENT = Symbol('@mmstack/primitives::store/SCOPE_PARENT');
export const STORE_SHARED_GLOBALS = Symbol(
  '@mmstack/primitives::store/STORE_SHARED_GLOBALS',
);
export const STORE_SHARED_OPTIONS = Symbol(
  '@mmstack/primitives::store/STORE_SHARED_OPTIONS',
);

/** @internal Option a child store node is built with: where it sits, and its root's journal hook. */
export const STORE_NODE = Symbol('@mmstack/primitives::store/STORE_NODE');

/** @internal The value of {@link STORE_NODE}. */
export type StoreNode = {
  root: WritableSignal<unknown>;
  path: readonly Key[];
  hook: TrackHook | undefined;
  /** What `STORE_SYNC_ROOTS` answers. */
  syncRoots: readonly object[];
};

/**
 * @internal The backing signals of the documents a store node stands on: its root's, or for a view
 * of another store that one's, and for an extended store both layers'. An option of `toStore` for
 * the view, and a property every node answers. An `opSync` is registered on them.
 */
export const STORE_SYNC_ROOTS: unique symbol = Symbol(
  '@mmstack/primitives::store/STORE_SYNC_ROOTS',
);

/** @internal How a fork of a synced store asks its replica about arrays. */
export const ARRAY_ROAD: unique symbol = Symbol(
  '@mmstack/primitives::store/ARRAY_ROAD',
);

/** @internal What a synced store shows as it takes a write, before what is held is shown on it. */
export const WRITTEN_AS: unique symbol = Symbol(
  '@mmstack/primitives::store/WRITTEN_AS',
);

/** @internal How `opSync` puts a store under the hold it was given. */
export const HOLD_JOIN: unique symbol = Symbol(
  '@mmstack/primitives::store/HOLD_JOIN',
);

/**
 * @internal Brand carrying a store's writability ('mutable' | 'writable' | 'readonly'), stamped
 * on every store proxy. Read by `extendStore` instead of re-deriving via `isWritableSignal`,
 * which would mis-classify a readonly scoped store (its backing `toWritable` still has a `set`).
 */
export const STORE_KIND = Symbol('@mmstack/primitives::store/STORE_KIND');

export type StoreKind = 'mutable' | 'writable' | 'readonly';

/**
 * @internal What `asReadonlyStore`, `mutate` and `inline` read off a store node. A symbol is never
 * a data key, so a store needs no name of its own for them.
 */
export const STORE_READONLY: unique symbol = Symbol(
  '@mmstack/primitives::store/STORE_READONLY',
);

/** @internal See {@link STORE_READONLY}. */
export const STORE_MUTATE: unique symbol = Symbol(
  '@mmstack/primitives::store/STORE_MUTATE',
);

/** @internal See {@link STORE_READONLY}. */
export const STORE_INLINE: unique symbol = Symbol(
  '@mmstack/primitives::store/STORE_INLINE',
);

const INLINE_NAMES: ReadonlyMap<symbol, string> = new Map<symbol, string>([
  [STORE_READONLY, 'asReadonlyStore'],
  [STORE_MUTATE, 'mutate'],
  [STORE_INLINE, 'inline'],
]);

/** @internal The inline name a node answers a helper's symbol under, any other key as it is. */
export function inlineNameOf(key: string | symbol): string | symbol {
  return typeof key === 'symbol' ? (INLINE_NAMES.get(key) ?? key) : key;
}

export const SIGNAL_FN_PROP = new Set([
  'set',
  'update',
  'mutate',
  'inline',
  'asReadonly',
]);

/**
 * Every property name a store node answers itself instead of routing to a child: the signal
 * methods above plus the store's own `asReadonlyStore`. A data key with one of these
 * names exists in the value but has no child node, so a path walker must stop at the parent and
 * read or write it through the parent's value.
 */
export const STORE_RESERVED_KEYS: ReadonlySet<string> = new Set([
  ...SIGNAL_FN_PROP,
  'asReadonlyStore',
]);

/** Whether a key is one the store node answers itself, so it cannot be walked into as a child. */
export function isStoreReservedKey(key: unknown): key is string {
  return typeof key === 'string' && STORE_RESERVED_KEYS.has(key);
}

/**
 * @internal
 * Maps a store's backing signal to its lazily-built child proxies, each held via a `WeakRef`.
 */
export type ProxyCache = WeakMap<
  object,
  Map<PropertyKey, WeakRef<Signal<any>>>
>;

/**
 * @internal
 * Prunes a cache entry once its proxy is reclaimed by the GC. The held value must reference
 * `target` only weakly: held values are retained by the registry until its cleanup callbacks
 * run (host tasks — they never run inside a synchronous burst), so a strong `target` here
 * keeps every dropped subtree's backing-signal ancestry alive across GCs. If `target` is
 * already dead its whole cache entry died with it (WeakMap), and there is nothing to prune.
 */
export type ProxyCleanupRegistry = FinalizationRegistry<{
  targetRef: WeakRef<object>;
  prop: PropertyKey;
}>;

export const PROXY_CACHE_TOKEN = new InjectionToken<ProxyCache>(
  '@mmstack/primitives:store-proxy-cache',
  {
    providedIn: 'root',
    factory: () => new WeakMap(),
  },
);

export const PROXY_CLEANUP_TOKEN = new InjectionToken<ProxyCleanupRegistry>(
  '@mmstack/primitives:store-proxy-cleanup',
  {
    providedIn: 'root',
    factory: () => {
      const cache = inject(PROXY_CACHE_TOKEN);
      return new FinalizationRegistry(({ targetRef, prop }) => {
        const target = targetRef.deref();
        if (!target) return;
        const store = cache.get(target);
        if (store) store.delete(prop);
      });
    },
  },
);

/**
 * @internal
 * Validates whether a value is a Signal Store.
 */
export function isStore<T>(value: unknown): value is SignalStore<T> {
  return (
    typeof value === 'function' &&
    value !== null &&
    (value as any)[IS_STORE] === true
  );
}
