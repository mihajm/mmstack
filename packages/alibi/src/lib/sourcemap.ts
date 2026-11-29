export type Insertion = readonly [offset: number, text: string];

export type SourceMapV3 = {
  version: 3;
  sources: string[];
  names: string[];
  mappings: string;
};

const BASE64 =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function vlq(value: number): string {
  let rest = value < 0 ? (-value << 1) | 1 : value << 1;
  let out = '';
  do {
    let digit = rest & 31;
    rest >>>= 5;
    if (rest > 0) digit |= 32;
    out += BASE64[digit];
  } while (rest > 0);
  return out;
}

const LF = 10;
const CR = 13;
const LS = 0x2028;
const PS = 0x2029;

// The line terminators of ECMAScript, which the compiler after this one counts too.
const isBreak = (code: number) =>
  code === LF || code === CR || code === LS || code === PS;

const hasBreak = (text: string) => /[\n\r\u2028\u2029]/.test(text);

/** The text with every insertion made, and a source map with a segment at every character of the original. */
export function insertions(
  text: string,
  edits: readonly Insertion[],
): { code: string; map: SourceMapV3 } {
  const ordered = edits
    .map(([offset, inserted], index) => ({ offset, inserted, index }))
    .sort((a, b) => a.offset - b.offset || a.index - b.index);
  for (const { offset, inserted } of ordered) {
    if (!Number.isInteger(offset) || offset < 0 || offset > text.length)
      throw new Error(`an insertion at ${offset} is outside the text`);
    if (hasBreak(inserted))
      throw new Error(`an insertion at ${offset} holds a line break`);
    if (
      offset > 0 &&
      text.charCodeAt(offset - 1) === CR &&
      text.charCodeAt(offset) === LF
    )
      throw new Error(`an insertion at ${offset} splits a CRLF`);
  }

  const pieces: string[] = [];
  const lines: string[] = [];
  let line = '';
  let generatedColumn = 0;
  let lastGeneratedColumn = 0;
  let originalLine = 0;
  let originalColumn = 0;
  let lastOriginalLine = 0;
  let lastOriginalColumn = 0;
  let next = 0;
  let copiedTo = 0;

  const insertAt = (offset: number) => {
    while (next < ordered.length && ordered[next]?.offset === offset) {
      const inserted = ordered[next]?.inserted ?? '';
      pieces.push(text.slice(copiedTo, offset), inserted);
      copiedTo = offset;
      generatedColumn += inserted.length;
      next++;
    }
  };

  for (let i = 0; i < text.length; i++) {
    insertAt(i);
    line +=
      (line === '' ? '' : ',') +
      vlq(generatedColumn - lastGeneratedColumn) +
      'A' +
      vlq(originalLine - lastOriginalLine) +
      vlq(originalColumn - lastOriginalColumn);
    lastGeneratedColumn = generatedColumn;
    lastOriginalLine = originalLine;
    lastOriginalColumn = originalColumn;
    const code = text.charCodeAt(i);
    const breaks =
      isBreak(code) && !(code === CR && text.charCodeAt(i + 1) === LF);
    if (breaks) {
      lines.push(line);
      line = '';
      generatedColumn = 0;
      lastGeneratedColumn = 0;
      originalLine++;
      originalColumn = 0;
    } else {
      generatedColumn++;
      originalColumn++;
    }
  }
  insertAt(text.length);
  pieces.push(text.slice(copiedTo));
  lines.push(line);

  return {
    code: pieces.join(''),
    map: { version: 3, sources: [''], names: [], mappings: lines.join(';') },
  };
}
