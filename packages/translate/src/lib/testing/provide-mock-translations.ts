import {
  computed,
  signal,
  type Provider,
  type ResourceStatus,
} from '@angular/core';
import { createIntl, createIntlCache, type IntlShape } from '@formatjs/intl';
import { compileTranslation } from '../compile';
import {
  formatToMessageParts,
  formatToText,
  type MessagePart,
  type MessageValues,
} from '../message-parts';
import { type UnknownStringKeyObject } from '../string-key-object.type';
import {
  type KeySignals,
  type MessageFormatOpts,
  TranslationStore,
} from '../translation-store';

/**
 * Options designed to feed into the mock translations function.
 */
export type MockTranslationOptions = {
  /**
   * If provided, allows overriding the default behavior of simply echoing translation keys back.
   * Format: Record of namespace -> (Translation shape similar to what you pass to `createNamespace`)
   *
   * Example:
   * ```ts
   * {
   *   home: { title: 'Mocked Title' },
   *   auth: { error: 'Mocked Error' }
   * }
   * ```
   */
  translations?: Record<string, UnknownStringKeyObject>;

  /**
   * When true, uses `@formatjs/intl` to process ICU message syntax (e.g. `{name}`, plurals, selects).
   * This gives you real variable interpolation in your test assertions.
   *
   * @default false — values are ignored and the raw message string is returned.
   *
   * @example
   * ```ts
   * provideMockTranslations({
   *   translations: { home: { greet: 'Hello {name}' } },
   *   formatValues: true,
   * })
   * // t('home.greet', { name: 'Alice' }) → 'Hello Alice'
   * ```
   */
  formatValues?: boolean;

  /**
   * The locale to use when `formatValues` is true.
   * @default 'en-US'
   */
  locale?: string;

  /**
   * Forwarded to `IntlMessageFormat` when `formatValues` is true — mirror your
   * app's `provideIntlConfig({ messageFormatOpts })` here for parity.
   */
  messageFormatOpts?: MessageFormatOpts;
};

/**
 * Provides an isolated mock `TranslationStore` usable across testing modules that use components
 * depending on `@mmstack/translate` APIs (like `Translate` directive, `Translator` pipe, or `injectNamespaceT`).
 *
 * This provider intercepts all translation logic, bypassing chunk loaders and Intl.
 * When a custom configuration isn't provided, formatMessage simply echoes the translation key, using dots `.`.
 *
 * ### Usage
 * ```typescript
 * TestBed.configureTestingModule({
 *   providers: [provideMockTranslations()]
 * });
 * ```
 */
export function provideMockTranslations(
  options?: MockTranslationOptions,
): Provider[] {
  const mappedMocks: Record<string, string> = {};

  if (options?.translations) {
    for (const [namespace, translationObj] of Object.entries(
      options.translations,
    )) {
      const compiled = compileTranslation(translationObj, namespace);

      for (const [key, val] of Object.entries(compiled.flat)) {
        const fullKey = `${namespace}::MMT_DELIM::${key}`;
        mappedMocks[fullKey] = val;
      }
    }
  }

  const locale = options?.locale ?? 'en-US';

  let intl: IntlShape | undefined;

  if (options?.formatValues) {
    intl = createIntl({ locale, messages: mappedMocks }, createIntlCache());
  }

  const intlForInjection =
    intl ?? createIntl({ locale, messages: mappedMocks }, createIntlCache());

  const mockFormat =
    <T>(
      format: (
        intl: IntlShape,
        key: string,
        message: string,
        values?: MessageValues,
        opts?: MessageFormatOpts,
      ) => T,
      verbatim: (text: string) => T,
    ) =>
    (key: string, values?: MessageValues): T => {
      const message = mappedMocks[key];
      if (!message) return verbatim(key.replaceAll('::MMT_DELIM::', '.'));
      if (!intl) return verbatim(message);
      return format(intl, key, message, values, options?.messageFormatOpts);
    };

  const keySignals = <T>(
    format: (key: string, values?: MessageValues) => T,
  ): KeySignals<T> => ({
    buildSimpleKeySignal: (key) => computed(() => format(key)),
    buildParamKeySignal: (key, values) => ({
      signal: computed(() => format(key, values)),
      container: new WeakMap(),
    }),
  });

  const formatMessage = mockFormat(formatToText, (text) => text);
  const formatParts = mockFormat<readonly MessagePart[]>(
    formatToMessageParts,
    (text) => [text],
  );

  return [
    {
      provide: TranslationStore,
      useValue: {
        locale: signal(locale),
        cacheIsWeak: false,
        formatMessage,
        ...keySignals(formatMessage),
        parts: keySignals(formatParts),
        hasLocaleLoaders: () => false,
        hasTranslationsFor: () => true,
        cancelPendingSwitches: () => {
          /* noop */
        },
        register: () => {
          /* noop */
        },
        registerOnDemandLoaders: () => {
          /* noop */
        },
        markSwitchIntent: () => {
          /* noop */
        },
        dynamicLocaleLoader: {
          status: signal<ResourceStatus>('idle'),
          hasValue: () => false,
          isLoading: signal(false),
          value: signal(null),
          error: signal(null),
        },
        loadQueue: signal([]),
        intl: computed(() => intlForInjection),
      },
    },
  ];
}
