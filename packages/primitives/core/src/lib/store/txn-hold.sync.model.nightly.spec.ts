import { differingSyncs } from './testing/txn-hold.sync.lockstep';
import {
  DEEPER,
  EXTRA,
  ITEM_KINDS,
  KINDS,
  MORE,
  RENAMES,
} from './testing/txn-hold.model';

// the long run of `txn-hold.sync.model.transcription.spec.ts`
describe('real stores, transactions and syncs do what the model does, many histories', () => {
  for (const k of [
    ...KINDS,
    ...MORE,
    ...EXTRA,
    ...DEEPER,
    ...RENAMES,
    ...ITEM_KINDS,
  ])
    it(
      k.name,
      async () => {
        const { found, held } = await differingSyncs(k, 1500, 3);
        expect(found).toBe('');
        expect(held > 0).toBe(k.name !== 'no transaction');
      },
      1_800_000,
    );
});
