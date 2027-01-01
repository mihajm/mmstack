import { withBound } from './testing/array-stamps.lockstep';
import { HIDDEN } from './testing/array-stamps.model';
import {
  lockstepOfSyncs,
  RealReplica,
  SYNC_KINDS,
  syncsPart,
} from './testing/array-stamps.sync.lockstep';

type Rec = Record<string, unknown>;
const isArray = (v: unknown): boolean => Array.isArray(v);

describe('stores that sync, in lockstep with the model of the array stamps', () => {
  for (const name of Object.keys(SYNC_KINDS)) {
    it(`${name}: every list and every write is the model's`, () => {
      expect(syncsPart(name, 1, 300)).toBeNull();
    });
    it(`${name}: the same with a bound of two`, () => {
      expect(withBound(2, () => syncsPart(name, 1, 100))).toBeNull();
    });
  }

  it.each(HIDDEN.map((x) => [x[0], x] as const))(
    'does not answer for %s',
    (_, [, policy, base, steps]) => {
      for (const isSent of [false, true])
        expect(
          lockstepOfSyncs(base as Rec[], steps, policy, 1, isSent),
        ).toBeNull();
    },
  );

  it.each([
    // a commit that counts up beside another count gives more than either shows
    ['rows with one key and a row function', 1202],
    // a clear beside a parent takes its author's own list, which the fork had not met
    ['whole lists by position', 859],
    ['a row function over whole lists', 2101],
  ])('was red once: %s, %i', (name, seed) => {
    expect(syncsPart(name, seed, seed + 1)).toBeNull();
  });

  it('control: a store that is handed writes without their stamps parts from the model', () => {
    RealReplica.fault = (env) => ({
      ...env,
      ops: env.ops.map((op) =>
        op.kind === 'set' && isArray(op.next) ? { ...op, st: undefined } : op,
      ),
    });
    try {
      for (const name of ['edits by position', 'forks by identity'])
        expect(syncsPart(name, 1, 100)).not.toBeNull();
    } finally {
      RealReplica.fault = undefined;
    }
  });
});
