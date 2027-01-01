import { type IntlShape } from '@formatjs/intl';
import { type MessageFormatOpts } from './translation-store';

/**
 * One part of a formatted message: words, or a tag with the parts it holds.
 * `'Read <b>the docs</b>'` is `['Read ', { tag: 'b', parts: ['the docs'] }]`.
 */
export type MessagePart =
  | string
  | { readonly tag: string; readonly parts: readonly MessagePart[] };

export type MessageValues = Record<string, string | number>;

type MessageElement = ReturnType<
  ReturnType<IntlShape['formatters']['getMessageFormat']>['getAst']
>[number];

type TagHandler = (chunks: unknown[]) => unknown;

const NO_TAGS: ReadonlySet<string> = new Set();

function collectTags(
  elements: readonly MessageElement[],
  into: Set<string>,
): Set<string> {
  for (const element of elements) {
    if ('children' in element) {
      into.add(element.value);
      collectTags(element.children, into);
    } else if ('options' in element) {
      for (const arm of Object.values(element.options))
        collectTags(arm.value, into);
    }
  }
  return into;
}

function tagsOf(
  intl: IntlShape,
  message: string,
  opts?: MessageFormatOpts,
): ReadonlySet<string> {
  if (!message.includes('<')) return NO_TAGS;
  try {
    // called as formatMessage calls it, so both share one cached parse
    const format = intl.formatters.getMessageFormat(
      message,
      intl.locale,
      intl.formats,
      { formatters: intl.formatters, ...opts },
    );
    return collectTags(format.getAst(), new Set());
  } catch {
    // formatMessage meets the same error and reports it
    return NO_TAGS;
  }
}

function handlersFor(
  tags: ReadonlySet<string>,
  handler: (tag: string) => TagHandler,
): Record<string, TagHandler> {
  return Object.fromEntries(Array.from(tags, (tag) => [tag, handler(tag)]));
}

function format(
  intl: IntlShape,
  id: string,
  message: string,
  values: Record<string, unknown> | undefined,
  opts?: MessageFormatOpts,
): unknown {
  return intl.formatMessage(
    { id, defaultMessage: message },
    values as MessageValues | undefined,
    opts,
  );
}

const keepWords: TagHandler = (chunks) => chunks;

/** Formats a message to its words; a tag nobody handles is left out. */
export function formatToText(
  intl: IntlShape,
  id: string,
  message: string,
  values?: MessageValues,
  opts?: MessageFormatOpts,
): string {
  const tags = tagsOf(intl, message, opts);
  const filled = tags.size
    ? {
        ...handlersFor(tags, () => keepWords),
        ...intl.defaultRichTextElements,
        ...values,
      }
    : values;

  return format(intl, id, message, filled, opts) as string;
}

/** Formats a message to a tree of words and tags. */
export function formatToMessageParts(
  intl: IntlShape,
  id: string,
  message: string,
  values?: MessageValues,
  opts?: MessageFormatOpts,
): readonly MessagePart[] {
  const nodes = new Set<unknown>();

  const toParts = (chunks: readonly unknown[]): MessagePart[] => {
    const parts: MessagePart[] = [];
    for (const chunk of chunks) {
      if (nodes.has(chunk)) {
        parts.push(chunk as MessagePart);
        continue;
      }
      const words = String(chunk);
      if (!words) continue;
      const last = parts.at(-1);
      if (typeof last === 'string') parts[parts.length - 1] = last + words;
      else parts.push(words);
    }
    return parts;
  };

  const handlers = handlersFor(
    tagsOf(intl, message, opts),
    (tag) => (chunks) => {
      const node: MessagePart = { tag, parts: toParts(chunks) };
      nodes.add(node);
      return node;
    },
  );

  // formatjs answers a string, one value or an array, by what the message holds
  const formatted = format(intl, id, message, { ...handlers, ...values }, opts);
  return toParts(Array.isArray(formatted) ? formatted : [formatted]);
}
