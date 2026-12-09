import { type WritableSignal } from '@angular/core';
import { type FaceWrite } from './write-face';

/** @internal What a journal gives the store for a signal it tracks. */
export interface TrackHook {
  /** The signal the tracked form was made from. */
  readonly raw: WritableSignal<unknown>;
  /** Before a write through a tracked form at `path` of this root. A throw refuses the write. */
  before(path: readonly PropertyKey[], write: FaceWrite): void;
  /** After that write: `landed` is false when it threw. */
  after(landed: boolean): void;
}

/** @internal Where a store node sits. */
export interface StoreAddress {
  /** The backing signal of the store's root. */
  readonly root: WritableSignal<unknown>;
  readonly path: readonly PropertyKey[];
  /** The node's own backing signal: a write through it runs no hook. */
  readonly source: WritableSignal<unknown>;
}

export const STORE_ADDRESS: unique symbol = Symbol(
  '@mmstack/primitives::store/address',
);

const hooks = new WeakMap<object, TrackHook>();
const walked = new WeakSet<object>();

/** @internal Registers the hook of a tracked form. */
export function declareTracked(tracked: object, hook: TrackHook): void {
  hooks.set(tracked, hook);
}

/** @internal The hook of a tracked form, if `sig` is one. */
export function trackHookOf(sig: object): TrackHook | undefined {
  return hooks.get(sig);
}

/** @internal Where a store node sits; `undefined` for anything that is not a store node. */
export function storeAddressOf(sig: unknown): StoreAddress | undefined {
  if (typeof sig !== 'function') return undefined;
  return (sig as unknown as Record<symbol, StoreAddress | undefined>)[
    STORE_ADDRESS
  ];
}

/** @internal Marks the backing signal of an immutable writable store's root. */
export function declareWalked(root: object): void {
  walked.add(root);
}

/** @internal Whether `root` backs an immutable writable store's root. */
export function isWalked(root: object): boolean {
  return walked.has(root);
}

/** @internal Counts a journal's tests read: what it retains, and how often its rarer machinery ran. */
export interface JournalRetained {
  readonly chains: number;
  readonly links: number;
  readonly visitorLinks: number;
  readonly frozen: number;
  readonly entries: number;
  readonly patched: number;
  readonly adoptedFields: number;
}

interface JournalProbe {
  readonly count: () => JournalRetained;
  readonly chains: (root: WritableSignal<unknown>) => Map<string, string>;
}

const probes = new WeakMap<object, JournalProbe>();

/** @internal Registers what a journal lets its tests read. */
export function declareJournalProbe(
  journal: object,
  probe: JournalProbe,
): void {
  probes.set(journal, probe);
}

const probeOf = (journal: object) => {
  const probe = probes.get(journal);
  if (!probe)
    throw new Error('transaction journal: a test seam of an unknown journal');
  return probe;
};

/** @internal What `journal` retains right now, for tests. */
export function retainedBy(journal: object): JournalRetained {
  return probeOf(journal).count();
}

/**
 * @internal For tests: each chain of a root's raw signal as text, by its path as JSON. `e` a unit,
 * `f` a field, `i` a wrote-inside link (each with its entry's seq), `k` known, `v` visitor.
 */
export function chainTextsBy(
  journal: object,
  root: WritableSignal<unknown>,
): Map<string, string> {
  return probeOf(journal).chains(root);
}
