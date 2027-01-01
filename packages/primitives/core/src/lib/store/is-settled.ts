import {
  signal,
  type Signal,
  untracked,
  type WritableSignal,
} from '@angular/core';
import { isRecordedElsewhere } from '../concurrent/active-transaction';
import { trackHookOf } from '../concurrent/journal-seam';
import { isMutable } from '../mutable';
import { STORE_SYNC_ROOTS } from './internals';

/** @internal What one `opSync` tells of itself on the document it syncs. */
export type SyncState = {
  readonly settled: Signal<boolean>;
  readonly holding: Signal<boolean>;
};

type Syncs = {
  states: readonly SyncState[];
  /** Made when someone asks: a store nobody asks about sets no signal. */
  asked?: WritableSignal<readonly SyncState[]>;
};

const known = new WeakMap<object, Syncs>();

const syncsOf = (root: object): Syncs => {
  let syncs = known.get(root);
  if (!syncs) known.set(root, (syncs = { states: [] }));
  return syncs;
};

const statesOf = (root: object): Signal<readonly SyncState[]> => {
  const syncs = syncsOf(root);
  return (syncs.asked ??= signal(syncs.states));
};

/** @internal The documents a source stands on. */
export const rootsOf = (source: Signal<unknown>): readonly object[] =>
  (source as { [STORE_SYNC_ROOTS]?: readonly object[] })[STORE_SYNC_ROOTS] ?? [
    trackHookOf(source)?.raw ?? source,
  ];

/**
 * @internal The document whose writes a hold can keep back for a sync of `source`. `undefined` for
 * a store on another signal, a mutable one and one that stands on two documents.
 */
export function holdableRootOf(
  source: Signal<unknown>,
): WritableSignal<unknown> | undefined {
  const roots = (source as { [STORE_SYNC_ROOTS]?: readonly object[] })[
    STORE_SYNC_ROOTS
  ] ?? [source];
  const [root] = roots as readonly WritableSignal<unknown>[];
  return roots.length === 1 &&
    typeof root.set === 'function' &&
    !isMutable(root) &&
    !isRecordedElsewhere(root)
    ? root
    : undefined;
}

/** @internal Registers a replica on the document it syncs. The answer takes it off again. */
export function declareSync(
  source: Signal<unknown>,
  state: SyncState,
): () => void {
  const all = rootsOf(source).map(syncsOf);
  const each = (next: (states: readonly SyncState[]) => SyncState[]): void => {
    for (const syncs of all) {
      const states = (syncs.states = next(syncs.states));
      untracked(() => syncs.asked?.set(states));
    }
  };
  each((states) => [...states, state]);
  return () => each((states) => states.filter((s) => s !== state));
}

/**
 * Whether a store shows nothing that is still to be taken back. It is `false` while a call of its
 * `opSync` that raised has not taken back all it wrote, or while it is not known what the document
 * shows: see {@link OpSync.settled}. Then an app that must not lose an edit waits with it.
 *
 * It takes any node of a store, a view made by `asReadonlyStore()`, a store made by `extendStore`,
 * or the signal that was synced, and answers for the whole document. With several syncs on one
 * store it is `true` when all of them are settled. A store that is not synced is always settled, so
 * a component need not know whether the one it was given is.
 *
 * The read is reactive: inside a `computed`, an `effect` or a template it runs again as the answer
 * changes.
 *
 * @example
 * const canEdit = computed(() => isSettled(todos));
 */
export function isSettled(source: Signal<unknown>): boolean {
  return rootsOf(source).every((root) =>
    statesOf(root)().every((state) => state.settled()),
  );
}

/**
 * Whether something written on a synced store is kept back until an open transaction ends: what the
 * transaction wrote, or an edit made in what only the transaction has put there. It is shown here
 * and sent to nobody yet: see {@link OpSync.holding}. An app can keep "all changes are saved" back
 * with it. For a store that `meshSync` syncs there is no need to: its `acked` waits for this too.
 *
 * It takes what {@link isSettled} takes and answers for the whole document: with several syncs on
 * one store it is `true` when one of them holds something. A store that is not synced holds nothing,
 * nor does one that is synced without a `hold` (see {@link transactionHold}).
 *
 * @example
 * const isDraft = computed(() => isHolding(todos));
 */
export function isHolding(source: Signal<unknown>): boolean {
  return rootsOf(source).some((root) =>
    statesOf(root)().some((state) => state.holding()),
  );
}
