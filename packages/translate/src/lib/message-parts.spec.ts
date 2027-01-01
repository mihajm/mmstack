import { TestBed } from '@angular/core/testing';
import { type MessagePart } from './message-parts';
import { injectUnsafeT, injectUnsafeTParts } from './register-namespace';
import { provideMockTranslations } from './testing/provide-mock-translations';
import {
  injectLocaleInternal,
  provideIntlConfig,
  TranslationStore,
} from './translation-store';

type Config = Parameters<typeof provideIntlConfig>[0];
type Messages = Record<string, Record<string, string>>;

function setup(messages: Messages, config: Partial<Config> = {}) {
  TestBed.configureTestingModule({
    providers: [
      provideIntlConfig({ defaultLocale: 'en-US', ...config } as Config),
    ],
  });
  const store = TestBed.inject(TranslationStore);
  store.register('m', messages);
  return store;
}

const unsafeT = () => TestBed.runInInjectionContext(() => injectUnsafeT());

let errors: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  errors.mockRestore();
  TestBed.runInInjectionContext(() => injectLocaleInternal().set('en-US'));
});

describe('t of a message that holds tags', () => {
  it.each([
    ['one tag', 'Read <b>this</b> now', 'Read this now'],
    ['nested tags', '<a>see <b>the</b> docs</a>', 'see the docs'],
    ['a tag that holds no words', 'Press <gear></gear> twice', 'Press  twice'],
    ['only an empty tag', '<gear></gear>', ''],
    ['a tag named as an Object member', '<toString>x</toString>', 'x'],
    ['a quoted tag', "'<b>'x'</b>'", '<b>x</b>'],
    ['a self-closing tag, which ICU reads as text', 'a <b/> c', 'a <b/> c'],
  ])('gives the words of %s', (_, message, words) => {
    setup({ 'en-US': { k: message } });
    expect(unsafeT()('m.k')).toBe(words);
    expect(errors).not.toHaveBeenCalled();
  });

  it('fills arguments in and around a tag, in the active locale', () => {
    const store = setup({
      'en-US': { k: '{who} has <b>{n, number}</b>' },
      'de-DE': { k: '<b>{n, number}</b> hat {who}' },
    });
    const t = unsafeT();
    expect(t('m.k', { who: 'Ana', n: 1234.5 })).toBe('Ana has 1,234.5');
    store.locale.set('de-DE');
    expect(t('m.k', { who: 'Ana', n: 1234.5 })).toBe('1.234,5 hat Ana');
  });

  it('finds the tags of plural and select arms', () => {
    setup({
      'en-US': {
        k: '{n, plural, one {<x>#</x> file} other {{g, select, a {<y>A</y>} other {<z>all</z>}} files}}',
      },
    });
    const t = unsafeT();
    expect(t('m.k', { n: 1, g: 'a' })).toBe('1 file');
    expect(t('m.k', { n: 2, g: 'a' })).toBe('A files');
    expect(t('m.k', { n: 2, g: 'q' })).toBe('all files');
  });

  it('leaves a tag the config already handles to its handler', () => {
    setup(
      { 'en-US': { k: '<b>bold</b> <i>word</i>' } },
      {
        defaultRichTextElements: {
          b: (chunks: unknown[]) => `<strong>${chunks.join('')}</strong>`,
        } as unknown as Config['defaultRichTextElements'],
        onWarn: () => undefined,
      },
    );
    expect(unsafeT()('m.k')).toBe('<strong>bold</strong> word');
  });

  it('keeps tags as text under ignoreTag', () => {
    setup(
      { 'en-US': { k: '<b>{x}</b>' } },
      { messageFormatOpts: { ignoreTag: true } },
    );
    expect(unsafeT()('m.k', { x: 1 })).toBe('<b>1</b>');
  });

  it('answers a message that cannot be formatted with its source', () => {
    setup({ 'en-US': { open: '<b>x', arg: '<b>{x}</b>' } });
    const t = unsafeT();
    expect(t('m.open')).toBe('<b>x');
    expect(t('m.arg')).toBe('<b>{x}</b>');
    expect(errors).toHaveBeenCalled();
  });
});

describe('a locale with no messages at all', () => {
  const plural = '{n, plural, one {one} two {two} other {many}}';

  it('reads the default message with the default locale rules', () => {
    const store = setup(
      { 'sl-SI': { k: plural, n: '{n, number}' } },
      { defaultLocale: 'sl-SI' },
    );
    store.locale.set('en-US');
    const t = unsafeT();
    expect(t('m.k', { n: 2 })).toBe('two');
    expect(t('m.n', { n: 12345.5 })).toBe('12.345,5');
  });

  it('keeps the configured named formats', () => {
    const store = setup(
      { 'en-US': { k: '{n, number, whole}' } },
      { formats: { number: { whole: { maximumFractionDigits: 0 } } } },
    );
    store.locale.set('de-DE');
    expect(unsafeT()('m.k', { n: 1234.5 })).toBe(
      new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 }).format(
        1234.5,
      ),
    );
  });
});

describe('injectUnsafeTParts', () => {
  const unsafeTParts = () =>
    TestBed.runInInjectionContext(() => injectUnsafeTParts());

  it.each<[string, string, readonly MessagePart[]]>([
    ['words only', 'Hello', ['Hello']],
    ['a whole message in one tag', '<b>x</b>', [{ tag: 'b', parts: ['x'] }]],
    [
      'nested tags',
      'a <l>b <b>c</b></l> d',
      ['a ', { tag: 'l', parts: ['b ', { tag: 'b', parts: ['c'] }] }, ' d'],
    ],
    [
      'a tag that holds no words',
      'Press <gear></gear>',
      ['Press ', { tag: 'gear', parts: [] }],
    ],
    ['only an empty tag', '<gear></gear>', [{ tag: 'gear', parts: [] }]],
    [
      'two tags of one name',
      '<b>x</b><b>y</b>',
      [
        { tag: 'b', parts: ['x'] },
        { tag: 'b', parts: ['y'] },
      ],
    ],
    ['a parse error, as its source', 'a <b>x', ['a <b>x']],
    ['a missing argument, as its source', '<b>{x}</b>', ['<b>{x}</b>']],
  ])('answers %s', (_, message, parts) => {
    setup({ 'en-US': { k: message } });
    expect(unsafeTParts()('m.k')).toEqual(parts);
  });

  it('answers a missing key with no parts', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    setup({ 'en-US': {} });
    expect(unsafeTParts()('m.nope')).toEqual([]);
    warn.mockRestore();
  });

  it('joins a filled argument with the words around it and drops an empty one', () => {
    setup({ 'en-US': { k: 'a {x} b <b>{y}</b>{z}' } });
    expect(unsafeTParts()('m.k', { x: 1, y: '', z: '' })).toEqual([
      'a 1 b ',
      { tag: 'b', parts: [] },
    ]);
  });

  it('turns a value outside the typed ones into words', () => {
    setup({ 'en-US': { k: 'is {x} <b>{x}</b>' } });
    const values = { x: true } as unknown as Record<string, string>;
    expect(unsafeTParts()('m.k', values)).toEqual([
      'is true ',
      { tag: 'b', parts: ['true'] },
    ]);
  });

  it('gives each locale its own order and tag names', () => {
    const store = setup({
      'en-US': { k: '<b>{n, number}</b> of <i>all</i>' },
      'de-DE': { k: '<x>alle</x>: <b>{n, number}</b>' },
    });
    const sig = unsafeTParts().asSignal('m.k', () => ({ n: 1234.5 }));
    expect(sig()).toEqual([
      { tag: 'b', parts: ['1,234.5'] },
      ' of ',
      { tag: 'i', parts: ['all'] },
    ]);
    store.locale.set('de-DE');
    expect(sig()).toEqual([
      { tag: 'x', parts: ['alle'] },
      ': ',
      { tag: 'b', parts: ['1.234,5'] },
    ]);
  });

  it.each([
    ['the locale lacks the key', { 'en-US': { other: 'x' } }],
    ['the locale has no messages at all', {}],
  ])('reads the default message with the default rules when %s', (_, more) => {
    const store = setup(
      {
        'sl-SI': {
          k: '{n, plural, one {<a>ena</a>} two {<b>dve {m, number}</b>} other {x}}',
        },
        ...more,
      },
      { defaultLocale: 'sl-SI' },
    );
    store.locale.set('en-US');
    expect(unsafeTParts()('m.k', { n: 2, m: 12345.5 })).toEqual([
      { tag: 'b', parts: ['dve 12.345,5'] },
    ]);
  });

  it('builds the tree even for a tag the config handles', () => {
    setup(
      { 'en-US': { k: '<b>x</b>' } },
      {
        defaultRichTextElements: {
          b: () => 'handled',
        } as unknown as Config['defaultRichTextElements'],
        onWarn: () => undefined,
      },
    );
    expect(unsafeTParts()('m.k')).toEqual([{ tag: 'b', parts: ['x'] }]);
  });

  it('answers the same tree until the message, locale or params change', () => {
    const store = setup({ 'en-US': { k: '<b>x</b>', p: '<b>{x}</b>' } });
    const parts = unsafeTParts();
    const params = { x: 1 };
    const [k, p] = [parts('m.k'), parts('m.p', params)];
    expect(parts('m.k')).toBe(k);
    expect(parts('m.p', params)).toBe(p);
    store.register('m', { 'en-US': { k: '<i>y</i>' } });
    expect(parts('m.k')).toEqual([{ tag: 'i', parts: ['y'] }]);
  });
});

describe('provideMockTranslations with tags', () => {
  const message = 'Hi <b>{name}</b>';

  function mock(formatValues: boolean) {
    TestBed.configureTestingModule({
      providers: [
        provideMockTranslations({
          translations: { m: { k: message } },
          formatValues,
        }),
      ],
    });
    return TestBed.runInInjectionContext(() => ({
      t: injectUnsafeT(),
      parts: injectUnsafeTParts(),
    }));
  }

  it('formats as the real store does under formatValues', () => {
    const { t, parts } = mock(true);
    expect(t('m.k', { name: 'Ana' })).toBe('Hi Ana');
    expect(parts('m.k', { name: 'Ana' })).toEqual([
      'Hi ',
      { tag: 'b', parts: ['Ana'] },
    ]);
  });

  it('answers the raw message or the key as one string otherwise', () => {
    const { t, parts } = mock(false);
    expect(t('m.k', { name: 'Ana' })).toBe(message);
    expect(parts('m.k', { name: 'Ana' })).toEqual([message]);
    expect(parts.asSignal('m.nope')()).toEqual(['m.nope']);
  });
});
