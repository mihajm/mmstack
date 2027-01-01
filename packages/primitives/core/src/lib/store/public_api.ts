export {
  forkStore,
  merge3,
  type Fork,
  type ForkStoreOptions,
  type ForkStrategy,
  type ReconcileFn,
} from './fork-store';
export { isStore, isStoreReservedKey, STORE_RESERVED_KEYS } from './internals';
export { isLeaf } from './leaf';
export { isHolding, isSettled } from './is-settled';
export { type LostWrite } from './txn-hold-document';
export {
  transactionHold,
  type TransactionHold,
  type TransactionHoldOptions,
} from './transaction-hold';
export {
  applyOps,
  diffOps,
  invertBatch,
  opLog,
  type AddedPolicy,
  type CreateOpLogOptions,
  type DiffOpsOptions,
  type EmitContext,
  type OpBatch,
  type OpLog,
  type OpLogDriver,
  type StoreOp,
} from './op-log';
export {
  compareHlc,
  compareTotal,
  createHlcClock,
  type Hlc,
  type HlcClock,
} from './hlc';
export {
  insertElement,
  keyedContainer,
  moveElement,
  orderedEntries,
  posBetween,
  POS_SEGMENT,
  rebalanceContainer,
  removeElement,
  wrappedContainer,
  type Anchor,
  type ContainerEntry,
  type ContainerNode,
  type KeyedContainer,
  type KeyedContainerConfig,
  type OrderedEntry,
  type SelfKeyedContainer,
} from './keyed-container';
export type { ArrayStamps } from './array-stamps';
export {
  compareSiblings,
  createConvergingApply,
  defaultFold,
  frontierEquals,
  isConflicted,
  isDeleted,
  keyedArray,
  lww,
  mergeThree,
  OP_PROTO_VERSION,
  opSync,
  ownEpochs,
  policyStrategy,
  positional,
  preserve,
  replace,
  rebaseOps,
  syncedFork,
  undoMerge,
  validateEnvelope,
  validateOps,
  type Conflicted,
  type ConvergingApply,
  type Deleted,
  type Dot,
  type DotFrontier,
  type FoldFn,
  type FoldPolicyEntry,
  type FoldResult,
  type MergeContext,
  type MergeFn,
  type MergePolicyEntry,
  type OpEnvelope,
  type OpSync,
  type OpSyncCheckpoint,
  type OpSyncOptions,
  type RebaseResult,
  type RegisterCheckpoint,
  type SyncedFork,
  type SyncOp,
  type AppliedFrontier,
  type LiveRegister,
  type SyncSibling,
} from './op-sync';
export {
  storeHistory,
  type StoreHistory,
  type StoreHistoryOptions,
} from './store-history';
export {
  createJournal,
  journalStore,
  memoryJournalPort,
  storeJournalPort,
  type Journal,
  type JournalEntry,
  type JournalKeyValueStore,
  type JournalLoad,
  type JournalOptions,
  type JournalPart,
  type JournalPort,
  type JournalStore,
  type JournalTip,
} from './journal';
export {
  persist,
  persistedStore,
  providePersistedStoreOptions,
  PERSISTED_STORE_OPTIONS,
  type AsyncStore,
  type PersistHandle,
  type PersistOptions,
  type PersistedStore,
  type PersistedStoreDefaults,
  type PersistedStoreOptions,
} from './persisted-store';
export {
  optimisticStore,
  type OptimisticStore,
  type OptimisticStoreFork,
} from './optimistic-store';
export { isOpaque, opaque, setOpaqueSymbol, type Opaque } from './opaque';
export {
  projection,
  reconcile,
  type ProjectionOptions,
  type ReconcileKey,
} from './projection';
export {
  createStoreContext,
  extendStore,
  mutableStore,
  store,
  toStore,
  type ExtendStoreOptions,
  type StoreOptions,
  type toStoreOptions,
} from './store';

export { asReadonlyStore, inline, mutate } from './store-fns';

export type {
  MutableSignalStore,
  SignalStore,
  WritableSignalStore,
} from './types';
