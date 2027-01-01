import { type WritableSignal } from '@angular/core';
import { HOLD_JOIN } from './internals';
import { HeldDocument, type LostWrite, type Seat } from './txn-hold-document';

/** What {@link transactionHold} returns: the `hold` option of `opSync` and of what is built on it. */
export type TransactionHold = {
  /** @internal */
  readonly [HOLD_JOIN]: (
    source: WritableSignal<unknown>,
    seat: Seat,
  ) => HeldDocument | undefined;
};

export type TransactionHoldOptions = {
  /**
   * An edit made while a transaction was open on the store was lost: see {@link LostWrite} for how
   * that comes. Called once for each write; a place that was written many times is told once, with
   * its last value. By then the document is as it is to stay, so the store may be read and written
   * from it. With no hook, dev mode warns once for each transaction.
   */
  readonly onLost?: (lost: LostWrite) => void;
};

/**
 * Keeps what a transaction writes on a synced store back until the transaction ends: it is shown
 * here, sent as one envelope when the transaction ends well, and an abort takes it back without a
 * peer having seen it. Given to `opSync`, `tabSync` and the other syncs as `hold`.
 *
 * It adds about 15 KB (gzipped) to a bundle. An app that opens no transaction on a synced store
 * does not need it, nor does one that may send a write at once and its undo after an abort, which is
 * what a sync without it does.
 *
 * Every sync of one store wants the same hold: one without it sends what the others keep back. One
 * value may be given to any number of syncs. On one store they hold as one, and `onLost` is called
 * once for a write; on several stores each holds for itself, and `onLost` is not told which store it
 * was, so give each its own where that matters.
 *
 * A `derived` or `pausable` source, a mutable store and an `extendStore` cannot be held: they are
 * synced as without the option, and dev mode warns.
 *
 * @example
 * const sync = opSync(todos, {
 *   writer: userId,
 *   hold: transactionHold({ onLost: (lost) => tell(lost) }),
 * });
 */
export function transactionHold(opt?: TransactionHoldOptions): TransactionHold {
  const onLost = opt?.onLost;
  return {
    [HOLD_JOIN]: (source, seat) => HeldDocument.join(source, seat, onLost),
  };
}
