import { isPlatformServer } from '@angular/common';
import {
  computed,
  DestroyRef,
  inject,
  Injectable,
  isDevMode,
  isSignal,
  makeStateKey,
  PLATFORM_ID,
  TransferState,
  untracked,
  type Signal,
} from '@angular/core';
import { type ResolveFn } from '@angular/router';
import {
  compileTranslation,
  type CompiledTranslation,
  type inferCompiledTranslationMap,
  type inferCompiledTranslationNamespace,
} from './compile';
import { replaceWithDelim } from './delim';
import { type MessagePart, type MessageValues } from './message-parts';
import { injectResolveParamLocale } from './resolver-locale';
import {
  type AnyStringRecord,
  type UnknownStringKeyObject,
} from './string-key-object.type';
import {
  injectDefaultLocale,
  injectIntlConfig,
  type KeySignals,
  TranslationStore,
} from './translation-store';

function equalRecord(a?: AnyStringRecord, b?: AnyStringRecord): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((k) => Object.hasOwn(b, k) && a[k] === b[k]);
}

function warnDefaultFallback(locale: string, defaultLocale: string) {
  if (!isDevMode()) return;
  console.warn(
    `[Translate] Failed to load translation for locale: ${locale}, falling back to the default locale (${defaultLocale}) translations.`,
  );
}

/**
 * The bare `t` call signature over a "namespaced key → parameters" map:
 * parameter-free keys take one argument, parameterized keys require their
 * variables object. Compose maps from several namespaces with an intersection
 * (`MapA & MapB`) to type a `t` spanning all of them.
 *
 * @typeParam TMap A key/parameter map, typically `inferCompiledTranslationMap<...>`.
 */
export type TFunction<TMap extends AnyStringRecord> = <
  TKey extends keyof TMap & string,
>(
  key: TKey,
  ...args: TMap[TKey] extends void ? [] : [TMap[TKey]]
) => string;

/**
 * The `t.asSignal` call signature — same key/parameter contract as
 * {@link TFunction}, but parameters are passed as a thunk and the result is a
 * `Signal<string>`.
 *
 * @typeParam TMap A key/parameter map, typically `inferCompiledTranslationMap<...>`.
 */
export type SignalTFunction<TMap extends AnyStringRecord> = <
  TKey extends keyof TMap & string,
>(
  key: TKey,
  ...args: TMap[TKey] extends void ? [] : [() => TMap[TKey]]
) => Signal<string>;

/**
 * The full typed translation function as returned by `registerNamespace`'s
 * `injectT`: the {@link TFunction} call signature carrying an `asSignal`
 * companion ({@link SignalTFunction}).
 *
 * @typeParam TMap A key/parameter map, typically `inferCompiledTranslationMap<...>`.
 */
export type TFunctionWithSignalConstructor<
  TMap extends AnyStringRecord,
  TFN extends TFunction<TMap> = TFunction<TMap>,
> = TFN & {
  asSignal: SignalTFunction<TMap>;
};

/**
 * Derives the fully typed `t` function type (call signature plus `asSignal`)
 * from a `CompiledTranslation` — exactly what `registerNamespace`'s `injectT`
 * returns for that namespace. Useful for typing a `t` received through another
 * seam (a facade, a generated type surface) without re-running registration.
 */
export type inferTFunction<
  T extends CompiledTranslation<UnknownStringKeyObject, string>,
> = TFunctionWithSignalConstructor<inferCompiledTranslationMap<T>>;

// Weak-cache pinning callback: keeps signals reachable for the consumer's
// lifetime; null in strong mode. Must run in an injection context.
function createPinner(
  store: TranslationStore,
): ((sig: object, container?: object) => void) | null {
  if (!store.cacheIsWeak) return null;
  const pinned = new Set<object>();
  inject(DestroyRef).onDestroy(() => pinned.clear());
  return (sig: object, container?: object) => {
    pinned.add(sig);
    if (container) pinned.add(container);
  };
}

export function addSignalFn<
  TMap extends AnyStringRecord,
  TFn extends TFunction<TMap>,
>(
  fn: TFn,
  store: TranslationStore,
  keyMap: Map<string, string>,
): TFunctionWithSignalConstructor<TMap, TFn> {
  const withSig = fn as TFunctionWithSignalConstructor<TMap, TFn>;
  const pin = createPinner(store);

  const asSignal = <TKey extends keyof TMap & string>(
    key: TKey,
    variables?: () => AnyStringRecord,
  ): Signal<string> => {
    const stringKey = key as string;

    let flatPath = keyMap.get(stringKey);

    if (flatPath === undefined) {
      flatPath = replaceWithDelim(stringKey);
      keyMap.set(stringKey, flatPath);
    }

    if (variables === undefined) {
      const sig = store.buildSimpleKeySignal(flatPath);
      pin?.(sig);
      return sig;
    }

    const varsFn = variables;
    const varsSignal = isSignal(varsFn)
      ? varsFn
      : computed(() => varsFn(), { equal: equalRecord });

    return computed(() => {
      const vars = varsSignal();
      const { signal, container } = store.buildParamKeySignal(flatPath, vars);
      pin?.(signal, container);
      return signal();
    });
  };

  withSig.asSignal = asSignal as unknown as TFunctionWithSignalConstructor<
    TMap,
    TFn
  >['asSignal'];

  return withSig;
}

export function createT<TMap extends AnyStringRecord>(
  store: TranslationStore,
  keyMap = new Map<string, string>(),
): TFunction<TMap> {
  const pin = createPinner(store);

  const fn = <TKey extends keyof TMap & string>(
    key: TKey,
    variables?: AnyStringRecord,
  ): string => {
    const stringKey = key as string;

    let k = keyMap.get(stringKey);

    if (k === undefined) {
      k = replaceWithDelim(stringKey);
      keyMap.set(stringKey, k);
    }

    if (variables === undefined) {
      const sig = store.buildSimpleKeySignal(k);
      pin?.(sig);
      return sig();
    }

    const { signal, container } = store.buildParamKeySignal(k, variables);
    pin?.(signal, container);
    return signal();
  };

  return fn as unknown as TFunction<TMap>;
}

/**
 * Shape accepted by a namespace loader: a direct `CompiledTranslation`, or an
 * ES-module-style object exposing one as `default` or `translation`. Lets
 * callers write `() => import('./quote.namespace')` instead of the more
 * verbose `() => import('./quote.namespace').then((m) => m.default)`.
 */
export type LoadedTranslation<
  T extends CompiledTranslation<UnknownStringKeyObject, string>,
> = T | { default: T } | { translation: T };

function isCompiledTranslation(
  value: unknown,
): value is CompiledTranslation<UnknownStringKeyObject, string> {
  return (
    !!value &&
    typeof value === 'object' &&
    'flat' in value &&
    'namespace' in value
  );
}

/**
 * @internal exported for unit testing
 *
 * Unwraps a loader result to a `CompiledTranslation`, accepting a direct value
 * or one under a `default` / `translation` export.
 */
export function resolveTranslationModule<
  T extends CompiledTranslation<UnknownStringKeyObject, string>,
>(loaded: LoadedTranslation<T>): T {
  if (isCompiledTranslation(loaded)) return loaded as T;
  if (loaded && typeof loaded === 'object') {
    const def = (loaded as { default?: unknown }).default;
    if (isCompiledTranslation(def)) return def as T;
    const tr = (loaded as { translation?: unknown }).translation;
    if (isCompiledTranslation(tr)) return tr as T;
  }
  throw new Error(
    '[@mmstack/translate] Loader did not return a CompiledTranslation. Expected the value from `createNamespace` / `createTranslation`, or a module exporting one as `default` or `translation`.',
  );
}

/**
 * Registers a translation namespace and returns helpers for consuming it:
 *
 * - `injectNamespaceT()` — an injection helper that yields a type-safe `t(key, vars?)`
 *   function (plus `t.asSignal(key, vars?)` for reactive keys) bound to this namespace.
 * - `resolveNamespaceTranslation` — an Angular `ResolveFn` you attach to a route's
 *   `resolve` so the relevant locale's translations are loaded before the route activates.
 *
 * Loaders are lazy: the default-locale translation is loaded only when needed
 * (or eagerly if `preloadDefaultLocale` is set in the intl config), and each
 * non-default locale loader runs only when its locale is the active one.
 *
 * @typeParam TDefault The `CompiledTranslation` type of the default-locale loader.
 * @param defaultTranslation Loader for the default locale. May return a
 *   `CompiledTranslation` directly, or an ES-module-style object exposing one
 *   as `default` or `translation`.
 * @param other Map of `locale → loader`, each loader returning a translation
 *   matching the default's namespace.
 * @returns A value that destructures either as a tuple
 *   `[injectFn, resolveFn]` (preferred — lets each call site pick its own
 *   names per namespace) or as an object
 *   `{ injectNamespaceT, resolveNamespaceTranslation }` (kept for backwards
 *   compatibility).
 *
 * @example
 * ```ts
 * // translations/app.namespace.ts
 * export const app = createNamespace('app', {
 *   greeting: 'Hello {name}!',
 *   nav: { home: 'Home' },
 * });
 *
 * export const appDE = app.createTranslation('de', {
 *   greeting: 'Hallo {name}!',
 *   nav: { home: 'Startseite' },
 * });
 *
 * // app-routes.ts — tuple destructure lets you name things per namespace
 * const [injectAppT, resolveApp] = registerNamespace(
 *   () => import('./translations/app.namespace').then((m) => m.app.translation),
 *   {
 *     de: () => import('./translations/app.namespace').then((m) => m.appDE),
 *   },
 * );
 *
 * export const routes: Routes = [
 *   {
 *     path: ':locale',
 *     resolve: { _t: resolveApp },
 *     // ...
 *   },
 * ];
 *
 * // in a component / service:
 * class HomeComponent {
 *   private readonly t = injectAppT();
 *   readonly greeting = this.t('app.greeting', { name: 'Alice' });
 *   readonly liveGreeting = this.t.asSignal('app.greeting', () => ({ name: name() }));
 * }
 * ```
 *
 * @example
 * ```ts
 * // Object form still works (back-compat):
 * const { injectNamespaceT, resolveNamespaceTranslation } = registerNamespace(...);
 * ```
 */
export function registerNamespace<
  TDefault extends CompiledTranslation<UnknownStringKeyObject, string>,
>(
  defaultTranslation: () => Promise<LoadedTranslation<TDefault>>,
  other: Record<
    string,
    () => Promise<
      LoadedTranslation<
        CompiledTranslation<
          UnknownStringKeyObject,
          inferCompiledTranslationNamespace<TDefault>,
          string
        >
      >
    >
  >,
) {
  type $Map = inferCompiledTranslationMap<TDefault>;
  type $BaseTFN = TFunction<$Map>;
  type $TFN = TFunctionWithSignalConstructor<$Map, $BaseTFN>;

  const keyMap = new Map<string, string>();

  const unwrappedDefault = (): Promise<TDefault> =>
    defaultTranslation().then(resolveTranslationModule);

  type LocaleLoader = () => Promise<
    CompiledTranslation<
      UnknownStringKeyObject,
      inferCompiledTranslationNamespace<TDefault>,
      string
    >
  >;
  const unwrappedOther: Record<string, LocaleLoader> = Object.fromEntries(
    Object.entries(other).map(([loc, loader]) => [
      loc,
      () => loader().then(resolveTranslationModule) as ReturnType<LocaleLoader>,
    ]),
  );

  const injectT = (): $TFN => {
    const store = inject(TranslationStore);

    return addSignalFn(createT(store, keyMap), store, keyMap);
  };

  let defaultTranslationLoaded = false;
  const loadedLocales = new Set<string>();

  // Load + register translations for `locale` without switching (shared by
  // resolver and warm). Idempotent via closure guards.
  const loadForLocale = async (
    store: TranslationStore,
    locale: string,
    defaultLocale: string,
    shouldPreloadDefault: boolean,
  ): Promise<'ready' | 'default-cached' | 'failed'> => {
    const tPromise = unwrappedOther[locale] as LocaleLoader | undefined;

    const promise = tPromise ?? unwrappedDefault;
    if (!promise) {
      if (isDevMode())
        console.warn(`No translation found for locale: ${locale}`);
      return 'failed';
    }

    if (promise === unwrappedDefault && defaultTranslationLoaded)
      return 'default-cached';

    if (tPromise && loadedLocales.has(locale)) return 'ready';

    try {
      const promises = [promise()];

      if (
        shouldPreloadDefault &&
        !defaultTranslationLoaded &&
        promise !== unwrappedDefault
      )
        promises.push(unwrappedDefault());

      const translations = await Promise.allSettled(promises);

      const fulfilled = translations.map((t) =>
        t.status === 'fulfilled' ? t.value : null,
      );

      if (fulfilled.every((v) => v === null))
        throw new Error('Failed to load translations');

      const [t, defaultT] = fulfilled;

      const ns = t?.namespace ?? defaultT?.namespace;
      if (!ns) throw new Error('No namespace found in translation');

      if (!t) warnDefaultFallback(locale, defaultLocale);

      if (isDevMode() && t && t.locale !== locale && t.locale)
        console.warn(`Expected locale to be ${locale} but got ${t.locale}`);

      store.registerOnDemandLoaders(ns, {
        ...unwrappedOther,
        [defaultLocale]: unwrappedDefault,
      });

      const toRegister: Record<string, Record<string, string>> = {};
      if (t) toRegister[locale] = t.flat;
      if (defaultT) toRegister[defaultLocale] = defaultT.flat;

      store.register(ns, toRegister);

      if (t) loadedLocales.add(locale);
      if (promise === unwrappedDefault || defaultT)
        defaultTranslationLoaded = true;
      return 'ready';
    } catch {
      if (isDevMode()) {
        console.warn(
          `Failed to load translation for locale: ${locale} — locale switch skipped.`,
        );
      }
      return 'failed';
    }
  };

  const resolver: ResolveFn<void> = async (snapshot) => {
    const store = inject(TranslationStore);

    const locale = injectResolveParamLocale(snapshot);
    const defaultLocale = injectDefaultLocale();
    const shouldPreloadDefault =
      injectIntlConfig()?.preloadDefaultLocale ?? false;

    const result = await loadForLocale(
      store,
      locale,
      defaultLocale,
      shouldPreloadDefault,
    );

    if (result !== 'failed' && locale !== untracked(store.locale))
      store.locale.set(locale);
  };

  // Speculatively load a locale's chunk without switching (hover-prefetch warm half).
  const warm = async (locale?: string): Promise<void> => {
    const store = inject(TranslationStore);
    const defaultLocale = injectDefaultLocale();
    const shouldPreloadDefault =
      injectIntlConfig()?.preloadDefaultLocale ?? false;
    await loadForLocale(
      store,
      locale || untracked(store.locale),
      defaultLocale,
      shouldPreloadDefault,
    );
  };

  return Object.assign([injectT, resolver, warm] as const, {
    injectNamespaceT: injectT,
    resolveNamespaceTranslation: resolver,
    warmNamespaceTranslation: warm,
  });
}

type UntypedTFunction<TNS extends string> = {
  (key: `${TNS}.${string}`, args?: Record<string, string | number>): string;
  asSignal: (
    key: `${TNS}.${string}`,
    args?: () => Record<string, string | number>,
  ) => Signal<string>;
};

/**
 * Registers a type-unsafe namespace for translations loaded from a remote
 * source where the key/value shape isn't known at compile time. The resolver
 * and `t` function work the same as {@link registerNamespace}, except keys are
 * typed only as `${ns}.${string}` and parameters are `Record<string, string>`
 * with no per-key validation.
 *
 * @typeParam TNS The namespace string literal type.
 * @param ns The namespace identifier (e.g. `'remote'`).
 * @param defaultTranslation Loader returning a raw `Record<string, string>` of
 *   flattened keys → translated values for the default locale.
 * @param other Map of `locale → loader`, each loader returning the same raw
 *   record shape.
 * @returns A value that destructures either as a tuple `[injectFn, resolveFn]`
 *   or as an object `{ injectNamespaceT, resolveNamespaceTranslation }` (back-compat).
 *
 * @example
 * ```ts
 * const [injectCmsT, resolveCms] = registerRemoteNamespace(
 *   'cms',
 *   () => fetch('/i18n/cms/en.json').then((r) => r.json()),
 *   {
 *     de: () => fetch('/i18n/cms/de.json').then((r) => r.json()),
 *   },
 * );
 *
 * // in a component:
 * const t = injectCmsT();
 * t('cms.banner.title', { campaign: 'Summer' }); // typed as string
 * ```
 */
export function registerRemoteNamespace<TNS extends string>(
  ns: TNS,
  defaultTranslation: () => Promise<Record<string, string>>,
  other: Record<string, () => Promise<Record<string, string>>>,
) {
  const keyMap = new Map<string, string>();

  let transferState: TransferState | null = null;
  let onServer = false;

  const loadRaw = (
    loader: () => Promise<Record<string, string>>,
    locale: string,
  ): Promise<Record<string, string>> => {
    const key = makeStateKey<Record<string, string>>(
      `@mmstack/translate:${ns}:${locale}`,
    );

    if (!onServer && transferState?.hasKey(key)) {
      return Promise.resolve(transferState.get(key, {}));
    }

    return loader().then((raw) => {
      if (onServer) transferState?.set(key, raw);
      return raw;
    });
  };

  const compileLoader =
    <TLocale extends string>(
      loader: () => Promise<Record<string, string>>,
      locale: TLocale,
    ) =>
    () =>
      loadRaw(loader, locale).then((raw) =>
        compileTranslation(raw, ns, locale),
      );

  const compiledOther: Record<
    string,
    () => Promise<CompiledTranslation<UnknownStringKeyObject, TNS>>
  > = Object.fromEntries(
    Object.entries(other).map(([loc, loader]) => [
      loc,
      compileLoader(loader, loc),
    ]),
  );

  const injectT = (): UntypedTFunction<TNS> => {
    const store = inject(TranslationStore);

    return addSignalFn(
      createT(store, keyMap),
      store,
      keyMap,
    ) as UntypedTFunction<TNS>;
  };

  let defaultTranslationLoaded = false;

  const loadedLocales = new Set<string>();
  const resolver: ResolveFn<void> = async (snapshot) => {
    const store = inject(TranslationStore);

    transferState = inject(TransferState, { optional: true });
    onServer = isPlatformServer(inject(PLATFORM_ID));

    const locale = injectResolveParamLocale(snapshot);

    const defaultLocale = injectDefaultLocale();
    const shouldPreloadDefault =
      injectIntlConfig()?.preloadDefaultLocale ?? false;

    const tPromise = other[locale] as (typeof other)[string] | undefined;

    const promise = tPromise ?? defaultTranslation;

    if (!promise && isDevMode()) {
      return console.warn(`No translation found for locale: ${locale}`);
    }

    if (
      (promise === defaultTranslation && defaultTranslationLoaded) ||
      (tPromise && loadedLocales.has(locale))
    ) {
      if (locale !== untracked(store.locale)) store.locale.set(locale);
      return;
    }

    let loaded = false;
    try {
      const requestedLocale =
        promise === defaultTranslation ? defaultLocale : locale;
      const promises = [loadRaw(promise, requestedLocale)];

      if (
        shouldPreloadDefault &&
        !defaultTranslationLoaded &&
        promise !== defaultTranslation
      )
        promises.push(loadRaw(defaultTranslation, defaultLocale));

      const translations = await Promise.allSettled(promises);

      const fulfilled = translations.map((t) =>
        t.status === 'fulfilled' ? t.value : null,
      );

      if (fulfilled.every((v) => v === null))
        throw new Error('Failed to load translations');

      const [baseT, baseDefaultT] = fulfilled;

      const t = baseT ? compileTranslation(baseT, ns, locale) : null;
      const defaultT = baseDefaultT
        ? compileTranslation(baseDefaultT, ns, defaultLocale)
        : null;

      if (!t) warnDefaultFallback(locale, defaultLocale);

      if (isDevMode() && t && t.locale !== locale && t.locale)
        console.warn(`Expected locale to be ${locale} but got ${t.locale}`);

      store.registerOnDemandLoaders(ns, {
        ...compiledOther,
        [defaultLocale]: compileLoader(defaultTranslation, defaultLocale),
      });

      const toRegister: Record<string, Record<string, string>> = {};
      if (t) toRegister[locale] = t.flat;
      if (defaultT) toRegister[defaultLocale] = defaultT.flat;

      store.register(ns, toRegister);

      if (t) loadedLocales.add(locale);
      if (promise === defaultTranslation || defaultT)
        defaultTranslationLoaded = true;
      loaded = true;
    } catch {
      if (isDevMode()) {
        console.warn(
          `Failed to load translation for locale: ${locale} — locale switch skipped.`,
        );
      }
    } finally {
      if (loaded && locale !== untracked(store.locale))
        store.locale.set(locale);
    }
  };

  return Object.assign([injectT, resolver] as const, {
    injectNamespaceT: injectT,
    resolveNamespaceTranslation: resolver,
  });
}

@Injectable({
  providedIn: 'root',
})
export class UnsafeTKeyMap {
  readonly map = new Map<string, string>();
}

type UnsafeReader<T> = {
  (key: string, params?: MessageValues): T;
  asSignal: (key: string, params?: () => MessageValues) => Signal<T>;
};

function injectUnsafeReader<T>(
  signalsOf: (store: TranslationStore) => KeySignals<T>,
): UnsafeReader<T> {
  const store = inject(TranslationStore);
  const signals = signalsOf(store);
  const map = inject(UnsafeTKeyMap).map;
  const pin = createPinner(store);

  const flatKey = (key: string): string => {
    let k = map.get(key);

    if (k === undefined) {
      k = replaceWithDelim(key);
      map.set(key, k);
    }

    return k;
  };

  const simple = (k: string): Signal<T> => {
    const sig = signals.buildSimpleKeySignal(k);
    pin?.(sig);
    return sig;
  };

  const withParams = (k: string, params: MessageValues): T => {
    const { signal, container } = signals.buildParamKeySignal(k, params);
    pin?.(signal, container);
    return signal();
  };

  const fn = (key: string, params?: MessageValues): T => {
    const k = flatKey(key);
    return params === undefined ? simple(k)() : withParams(k, params);
  };

  fn.asSignal = (key: string, params?: () => MessageValues): Signal<T> => {
    const k = flatKey(key);
    if (!params) return simple(k);

    const paramsSignal = isSignal(params)
      ? params
      : computed(() => params(), { equal: equalRecord });

    return computed(() => withParams(k, paramsSignal()));
  };

  return fn;
}

/**
 * Power-user escape hatch that returns a fully untyped translation function.
 * Intended for use alongside {@link injectAddTranslations} when translations
 * are added imperatively (e.g. from a remote API), or for cross-namespace
 * lookups where the typed API would be impractical.
 *
 * @example
 * ```ts
 * const t = injectUnsafeT();
 * t('any.namespace.key', { name: 'Alice', count: 3 });
 * const sig = t.asSignal('any.namespace.key', () => ({ name: name() }));
 * ```
 */
export function injectUnsafeT(): UnsafeReader<string> {
  return injectUnsafeReader((store) => store);
}

/**
 * Like {@link injectUnsafeT}, for a message that holds tags: answers it as a
 * tree of words and tags, so each tag can be rendered as a component or an
 * element. Tag names are read from the message, and may differ by locale.
 *
 * - Arguments are filled in the locale the message came from, as `t` does.
 * - A tag that holds no words (`<icon></icon>`) is kept, with empty `parts`.
 * - A missing key is `[]`; a message that cannot be formatted is its source, as one string.
 * - An argument must not share its name with a tag of the same message.
 *
 * @example
 * ```ts
 * // 'cms.terms': 'Hi {name}, read <link>the <b>terms</b></link>'
 * const parts = injectUnsafeTParts();
 * parts('cms.terms', { name: 'Alice' });
 * // ['Hi Alice, read ', { tag: 'link', parts: ['the ', { tag: 'b', parts: ['terms'] }] }]
 * const sig = parts.asSignal('cms.terms', () => ({ name: name() }));
 * ```
 */
export function injectUnsafeTParts(): UnsafeReader<readonly MessagePart[]> {
  return injectUnsafeReader((store) => store.parts);
}
