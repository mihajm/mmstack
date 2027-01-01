import { differingSyncs } from './testing/txn-hold.sync.lockstep';
import {
  DEEPER,
  EXTRA,
  ITEM_KINDS,
  KINDS,
  MORE,
  RENAMES,
} from './testing/txn-hold.model';

describe('real stores, transactions and syncs do what the model does', () => {
  for (const k of [
    ...KINDS,
    ...MORE,
    ...EXTRA,
    ...DEEPER,
    ...RENAMES,
    ...ITEM_KINDS,
  ])
    it(k.name, async () => {
      const { found, held } = await differingSyncs(k, 40, 7);
      expect(found).toBe('');
      expect(held > 0).toBe(k.name !== 'no transaction');
    });
});
