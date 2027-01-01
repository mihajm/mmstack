import { describe, expect, it, vi } from 'vitest';
import {
  DEEPER,
  EXTRA,
  ITEM_KINDS,
  KINDS,
  MORE,
  RENAMES,
} from './testing/txn-hold.model';
import { differing } from './testing/txn-hold.lockstep';

vi.setConfig({ testTimeout: 3_600_000 });

// The long runs of `txn-hold.lockstep.model.transcription.spec.ts`.

describe('the hold does what its model does, over many histories', () => {
  for (const seed of [12, 21, 31]) {
    for (const k of [
      ...KINDS,
      ...MORE,
      ...EXTRA,
      ...DEEPER,
      ...RENAMES,
      ...ITEM_KINDS,
    ])
      it(`${k.name}, from seed ${seed}`, () =>
        expect(differing(k, 4000, seed).found).toBe(''));
  }
});
