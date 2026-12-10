// A declaration's own words: the first paragraph of its leading doc comment, copied from the source text.
// Pure text work; nothing is generated or rewritten beyond removing the comment's ` * ` decoration and
// joining the paragraph's wrapped lines with single spaces.

/** Longest doc kept, in characters; a longer paragraph is cut and ends in `…`. */
export const DOC_CAP = 300;

/** The last `/** ... *\/` block in the trivia between `pos` and the first token at or after it. */
const lastDocBlock = (
  text: string,
  pos: number,
  end: number,
): string | undefined => {
  let i = pos;
  let doc: string | undefined;
  while (i < end) {
    const c = text.charAt(i);
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '﻿') i++;
    else if (text.startsWith('//', i)) {
      const nl = text.indexOf('\n', i);
      i = nl < 0 ? end : nl + 1;
    } else if (text.startsWith('/*', i)) {
      const close = text.indexOf('*/', i + 2);
      if (close < 0) return doc;
      const block = text.slice(i, close + 2);
      if (block.startsWith('/**') && block !== '/**/') doc = block;
      i = close + 2;
    } else break;
  }
  return doc;
};

/** First paragraph of a doc block: up to a blank line or the first `@tag` line. */
export const firstParagraph = (block: string): string | undefined => {
  const body = block.replace(/^\/\*\*/, '').replace(/\*\/$/, '');
  const lines: string[] = [];
  for (const raw of body.split('\n')) {
    const line = raw.replace(/^\s*\*(?!\/) ?/, '').trim();
    if (!line) {
      if (lines.length) break;
      continue;
    }
    if (line.startsWith('@')) break;
    lines.push(line);
  }
  const text = lines.join(' ');
  if (!text) return undefined;
  return text.length > DOC_CAP ? `${text.slice(0, DOC_CAP - 1)}…` : text;
};

/** The leading doc of a statement that spans `[pos, end)` in `text` (pos includes leading trivia). */
export const leadingDoc = (
  text: string,
  pos: number,
  end: number,
): string | undefined => {
  const block = lastDocBlock(text, pos, end);
  return block ? firstParagraph(block) : undefined;
};
