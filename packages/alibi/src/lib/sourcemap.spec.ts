import { SourceMap } from 'node:module';
import { insertions, type Insertion } from './sourcemap';

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PIECES = [
  'a',
  'b',
  ' ',
  'x = 1;',
  'é',
  'ü',
  '😀',
  '中',
  '\t',
  '\n',
  '\n',
  '\r\n',
  '\r',
  '\u2028',
  '\u2029',
];
const INSERTED = ['(', ')', 'globalThis.__alibi_h("k:1");', 'ä', '😀', ''];

const BREAKS = /\r\n|[\n\r\u2028\u2029]/g;

/** Zero-based line and column of every offset, counted without the code under test. */
function positions(text: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let line = 0;
  let column = 0;
  let i = 0;
  BREAKS.lastIndex = 0;
  for (let m = BREAKS.exec(text); ; m = BREAKS.exec(text)) {
    const end = m === null ? text.length : m.index + m[0].length;
    for (; i < end; i++) out.push([line, column++]);
    if (m === null) break;
    line++;
    column = 0;
  }
  out.push([line, column]);
  return out;
}

function randomText(next: () => number): string {
  const length = Math.floor(next() * 40);
  let text = '';
  for (let i = 0; i < length; i++)
    text += PIECES[Math.floor(next() * PIECES.length)];
  return text;
}

function randomEdits(text: string, next: () => number): Insertion[] {
  const allowed: number[] = [];
  for (let i = 0; i <= text.length; i++)
    if (!(text[i - 1] === '\r' && text[i] === '\n')) allowed.push(i);
  const count = Math.floor(next() * 12);
  const edits: Insertion[] = [];
  for (let k = 0; k < count; k++) {
    const offset = allowed[Math.floor(next() * allowed.length)] ?? 0;
    const piece = INSERTED[Math.floor(next() * INSERTED.length)] ?? '';
    edits.push([offset, `${piece}#${k}`]);
  }
  return edits;
}

/** Where each original offset lands in the generated text: after every insertion at or before it. */
const shifted = (edits: readonly Insertion[], offset: number) =>
  offset +
  edits
    .filter(([at]) => at <= offset)
    .reduce((sum, [, text]) => sum + text.length, 0);

function expectedCode(text: string, edits: readonly Insertion[]): string {
  let code = '';
  for (let i = 0; i <= text.length; i++) {
    for (const [at, inserted] of edits) if (at === i) code += inserted;
    code += text[i] ?? '';
  }
  return code;
}

function check(text: string, edits: readonly Insertion[]) {
  const { code, map } = insertions(text, edits);
  expect(code).toBe(expectedCode(text, edits));

  const generated = positions(code);
  const original = positions(text);
  const consumer = new SourceMap({
    file: '',
    sourceRoot: '',
    sourcesContent: [],
    ...map,
  });
  for (let i = 0; i < text.length; i++) {
    const [line, column] = generated[shifted(edits, i)] ?? [-1, -1];
    const entry = consumer.findEntry(line, column);
    expect(
      'originalLine' in entry
        ? [entry.originalLine, entry.originalColumn]
        : undefined,
      `offset ${i} of ${JSON.stringify(text)}`,
    ).toEqual(original[i]);
  }

  let removed = code;
  const byPosition = edits
    .map(([at, inserted], index) => ({ at, inserted, index }))
    .sort((a, b) => b.at - a.at || b.index - a.index);
  for (const { at, inserted, index } of byPosition) {
    const before = edits
      .filter(([other], k) => other < at || (other === at && k < index))
      .reduce((sum, [, t]) => sum + t.length, 0);
    const start = at + before;
    expect(removed.slice(start, start + inserted.length)).toBe(inserted);
    removed = removed.slice(0, start) + removed.slice(start + inserted.length);
  }
  expect(removed).toBe(text);
}

describe('insertions', () => {
  it('maps every original character back, for random texts and insertions', () => {
    for (let seed = 1; seed <= 400; seed++) {
      const next = rng(seed);
      const text = randomText(next);
      check(text, randomEdits(text, next));
    }
  });

  it('keeps several insertions at one offset in their order', () => {
    const { code } = insertions('ab', [
      [1, '1'],
      [0, 'x'],
      [1, '2'],
      [1, '3'],
    ]);
    expect(code).toBe('xa123b');
    check('ab', [
      [1, '1'],
      [0, 'x'],
      [1, '2'],
    ]);
  });

  it('maps lines with non-ASCII characters, empty lines and every kind of line break', () => {
    const text = 'é😀 a\n\n\r\nb\u2028c\u2029\rd😀e\n';
    check(text, [
      [0, '(H, '],
      [3, 'ä'],
      [6, '<'],
      [11, '😀'],
      [text.length, ')'],
    ]);
  });

  it('gives an empty text and no insertions an empty map', () => {
    expect(insertions('', [])).toEqual({
      code: '',
      map: { version: 3, sources: [''], names: [], mappings: '' },
    });
    expect(insertions('', [[0, 'a']]).code).toBe('a');
  });

  it('writes a segment for each character, with an inserted piece covered by the character before it', () => {
    expect(insertions('ab\ncd', [[1, 'XY']]).map.mappings).toBe(
      'AAAA,GAAC,CAAC;AACF,CAAC',
    );
  });

  it('throws on an insertion it cannot map', () => {
    expect(() => insertions('ab', [[1, 'a\nb']])).toThrow(/line break/);
    expect(() => insertions('ab', [[1, 'a\u2028']])).toThrow(/line break/);
    expect(() => insertions('ab', [[3, 'a']])).toThrow(/outside/);
    expect(() => insertions('ab', [[-1, 'a']])).toThrow(/outside/);
    expect(() => insertions('a\r\nb', [[2, 'x']])).toThrow(/CRLF/);
  });
});
