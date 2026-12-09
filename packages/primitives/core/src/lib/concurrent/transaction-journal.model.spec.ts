/** Property proofs for a transaction journal over the pure ledger, judged by the oracle. */
import { describe, expect, it } from 'vitest';
import { type Variant } from './testing/transaction-journal-model';
import {
  foldPrefix,
  tagTraces,
  type PropertyId,
} from './testing/transaction-journal-oracle';
import {
  MODES,
  SEEDS,
  defineGeneratedProperties,
  definePins,
  defineTwinProperties,
  foldTwin,
  handOver,
  ledger,
  sweep,
  tagTwin,
} from './testing/transaction-journal-properties';

describe('transaction journal model: generated properties', () => {
  defineGeneratedProperties(ledger());
});

describe('transaction journal model: every neuter turns its property red', () => {
  const neuters: readonly (readonly [PropertyId, Variant])[] = [
    ['J-1', 'blind'],
    ['J-1', 'value-only'],
    ['J-2', 'misreport'],
    ['J-4', 'fold-copy'],
    ['J-5', 'clear-drops'],
    ['J-6', 'seq-per-transaction'],
    ['J-7', 'committed-newest'],
    ['J-7', 'committed-oldest-pre'],
    ['J-1', 'visitor-blind'],
    ['J-7', 'release-on-fold'],
    ['J-8', 'undo-again'],
  ];
  for (const [p, v] of neuters) {
    it(`${p} neuter: ${v}`, () => {
      const red = MODES.reduce(
        (n, [, opt]) => n + sweep(ledger(v), opt).failing[p],
        0,
      );
      expect(red).toBeGreaterThan(0);
    });
  }
});

describe('transaction journal model: twin properties', () => {
  defineTwinProperties(ledger());

  it('J-3 neuter: no-hand-over', () => {
    let red = 0;
    for (let seed = 1; seed <= SEEDS; seed++)
      if (!handOver(ledger('no-hand-over'), seed).landsFirstPre) red++;
    expect(red).toBeGreaterThan(0);
  });
  it('J-4 neuter: fold-drops', () => {
    let red = 0;
    for (let seed = 1; seed <= SEEDS; seed++)
      if (!foldTwin(ledger('fold-drops'), foldPrefix(seed, true)).values) red++;
    expect(red).toBeGreaterThan(0);
  });
  it('J-9 neuter: coalesce', () => {
    let red = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const { single, split } = tagTraces(seed);
      if (!tagTwin(ledger('coalesce'), single, split).same) red++;
    }
    expect(red).toBeGreaterThan(0);
  });
});

describe('transaction journal model: pins', () => {
  definePins(ledger());
});
