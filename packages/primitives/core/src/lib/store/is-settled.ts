import {
  signal,
  type Signal,
  untracked,
  type WritableSignal,
} from '@angular/core';
import { trackHookOf } from '../concurrent/journal-seam';
import { STORE_SYNC_ROOTS } from './internals';

/** @internal What one `opSync` tells of itself on the document it syncs. */
export type SyncState = { readonly settled: Signal<boolean> };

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

const rootsOf = (source: Signal<unknown>): readonly object[] =>
  (source as { [STORE_SYNC_ROOTS]?: readonly object[] })[STORE_SYNC_ROOTS] ?? [
    trackHookOf(source)?.raw ?? source,
  ];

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
