import { describe, expect, it } from 'vitest';
import {
  changesOf,
  check,
  KINDS,
  REACHES,
  type Kind,
  type Reach,
  type Way,
  WAYS,
} from './corpus.support';

const THIRD = process.env['ALIBI_CORPUS_THIRD'] === '1';
const ONLY = process.env['ALIBI_CORPUS_KINDS']?.split(',');
const NAMED = process.env['ALIBI_CORPUS_WAYS']?.split(',');

/** Every way with the kind of edit under every reach, or a fixed third of them. */
const entriesOf = (kind: Kind) =>
  WAYS.flatMap((w, i) =>
    changesOf(w, kind) === undefined || !(NAMED?.includes(w.name) ?? true)
      ? []
      : REACHES.flatMap((r, j): (readonly [Way, Reach])[] =>
          !THIRD || (i * REACHES.length + j) % 3 === 0 ? [[w, r]] : [],
        ),
  );

describe(
  'the cached run after an edit equals a full run, over the corpus',
  { timeout: 600_000 },
  () => {
    for (const kind of KINDS.filter((k) => ONLY?.includes(k) ?? true))
      it(`an edit of the kind ${kind}`, async () => {
        const { checked } = await check(`prove-${kind}`, kind, entriesOf(kind));
        expect(checked.length).toBeGreaterThan(0);
        expect(checked.some((c) => c.reused.length > 0)).toBe(true);
        expect(checked.filter((c) => c.broken.length > 0)).toEqual([]);
        expect(checked.flatMap((c) => c.diffs)).toEqual([]);
        expect(checked.flatMap((c) => c.rerun)).toEqual([]);
      });
  },
);
