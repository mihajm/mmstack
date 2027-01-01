import { type Signal } from '@angular/core';
import {
  currentRecorder,
  declareWriteHold,
  writeHoldOf,
} from '../concurrent/active-transaction';
import type { Transaction } from '../concurrent/transaction';
import { holdableRootOf, rootsOf } from './is-settled';

/** What one sync of a store does with the writes of a transaction. */
type SyncOfStore = {
  /** `unasked`: the app did not say. */
  readonly hold: 'on' | 'off' | 'unasked';
  /** Whether it is the sync that writes the store right now, and not the app. */
  readonly isWriting: () => boolean;
};

const syncs = new WeakMap<object, Set<SyncOfStore>>();

const refused = new WeakSet<object>();
const differing = new WeakSet<object>();
const sent = new WeakSet<object>();
/** Warns once for each document. */
const tell = (
  told: WeakSet<object>,
  roots: readonly object[],
  text: string,
): void => {
  if (roots.some((root) => told.has(root))) return;
  for (const root of roots) told.add(root);
  console.warn(`[@mmstack/primitives] ${text}`);
};

const CANNOT =
  'this store cannot keep the writes of a transaction back: it is a `derived` or `pausable` one, a mutable one or an `extendStore`';

/**
 * @internal Dev mode only. Tells an app what a transaction on this synced store does, where that may
 * be another thing than it expects: once for a store. The answer takes the sync off again.
 */
export function adviseOnHold(
  source: Signal<unknown>,
  hold: object | false | undefined,
  isWriting: () => boolean,
): () => void {
  const canHold = !!holdableRootOf(source);
  const roots = rootsOf(source);
  const self: SyncOfStore = {
    hold: hold ? 'on' : hold === false ? 'off' : 'unasked',
    isWriting,
  };

  if (hold && !canHold)
    tell(
      refused,
      roots,
      `\`hold\` was given to a sync, but ${CANNOT}. What a transaction writes on it is sent at once, and an abort sends the undo. Sync the store it is made from, or leave \`hold\` out.`,
    );

  for (const root of roots) {
    let all = syncs.get(root);
    if (!all) syncs.set(root, (all = new Set()));
    const others = [...all];
    all.add(self);
    if (canHold && others.some((one) => (one.hold === 'on') !== !!hold))
      tell(
        differing,
        roots,
        'two syncs of one store do not agree on `hold`. The one without it sends what a transaction writes at once, so the other one keeps it back for nothing. Give every sync of the store the same `hold`.',
      );
    if (writeHoldOf(root)) continue;

    const look = (): void => {
      const txn = currentRecorder() as Transaction | null;
      if (!txn || txn.closed) return;
      const now = [...(syncs.get(root) ?? [])];
      if (now.some((one) => one.isWriting())) return;
      if (writeHoldOf(root) === watch) declareWriteHold(root, undefined);
      if (!now.some((one) => one.hold === 'unasked')) return;
      tell(
        sent,
        roots,
        `a transaction wrote a synced store. The write is sent at once, and an abort sends the undo. ${
          canHold
            ? 'To send it when the transaction ends, and nothing after an abort, add `hold: transactionHold()` to the options of the sync.'
            : `It stays so: ${CANNOT}.`
        } To keep it as it is without this warning, pass \`hold: false\`.`,
      );
    };
    const watch = {
      isKeeping: false,
      write: <R>(_path: unknown, _run: unknown, recorded: () => R): R => {
        look();
        return recorded();
      },
      expect: (): undefined => {
        look();
        return undefined;
      },
    };
    declareWriteHold(root, watch);
  }

  return () => {
    for (const root of roots) syncs.get(root)?.delete(self);
  };
}

/** Whether some sync of the store keeps the writes of transactions back. */
export const isKeptByAnother = (source: Signal<unknown>): boolean => {
  const root = holdableRootOf(source);
  return !!root && !!writeHoldOf(root)?.isKeeping;
};
