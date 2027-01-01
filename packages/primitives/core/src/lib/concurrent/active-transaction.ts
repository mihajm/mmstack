import { type WritableSignal } from '@angular/core';
import { type MutableSignal } from '../mutable';
import type { RecordOptions } from './transaction';
import { writeFace } from './write-face';

type Recorder = {
  record(sig: WritableSignal<unknown>, opt?: RecordOptions): void;
};

let active: Recorder | null = null;

/** @internal The recorder in effect right now. */
export function currentRecorder(): Recorder | null {
  return active;
}

/** @internal Swap the active recorder; returns the previous one. */
export function swapRecorder(next: Recorder | null): Recorder | null {
  const prev = active;
  active = next;
  return prev;
}

/** @internal What a synced document does with the writes made on it. */
export interface WriteHold {
  /** Whether it keeps writes back. One that does not only looks at them. */
  readonly isKeeping: boolean;
  /**
   * Runs a write of the node at `path` with `run`, or with `recorded`, the same with an undo entry,
   * when nothing has to be kept back.
   */
  write<R>(path: readonly PropertyKey[], run: () => R, recorded: () => R): R;
  /**
   * A transaction is about to write the signal. The answer runs as its slice ends. `true`: the write
   * is kept back already; `undefined`: record the signal as any other.
   */
  expect(recorder: object): (() => void) | true | undefined;
}

const writeHolds = new WeakMap<object, WriteHold>();

/** @internal Sets, or with `undefined` ends, what holds the writes of a document back. */
export function declareWriteHold(
  root: object,
  hold: WriteHold | undefined,
): void {
  if (hold) writeHolds.set(root, hold);
  else writeHolds.delete(root);
}

/** @internal What holds the writes of a document back; `undefined` for one that is not synced. */
export function writeHoldOf(root: object): WriteHold | undefined {
  return writeHolds.get(root);
}

type Closing = { readonly closed: boolean };
type CloseHook = (isAborted: boolean) => void;
type HeldMark = (sig: WritableSignal<unknown>, pre: unknown) => void;
const closeHooks = new WeakMap<Closing, CloseHook[]>();
const heldMarks = new WeakMap<object, HeldMark>();

/** @internal Run `fn` once when `txn` closes (after its undo pass, on commit and abort alike). */
export function onTransactionClose(txn: Closing, fn: CloseHook): void {
  if (txn.closed) return fn(false);
  let list = closeHooks.get(txn);
  if (!list) closeHooks.set(txn, (list = []));
  list.push(fn);
}

/** @internal What is to run now that `txn` has closed. */
export function takeCloseHooks(txn: Closing): readonly CloseHook[] | undefined {
  const hooks = closeHooks.get(txn);
  closeHooks.delete(txn);
  return hooks;
}

/** @internal How a transaction logs a write that a document keeps back. */
export function declareHeldMark(txn: object, mark: HeldMark): void {
  heldMarks.set(txn, mark);
}

/**
 * @internal `txn` writes `sig`, which showed `pre`, and the document of `sig` keeps that back: it is
 * in the log without an undo. What an entry recorded before is fixed as it is now.
 */
export function markHeld(
  txn: object,
  sig: WritableSignal<unknown>,
  pre: unknown,
): void {
  heldMarks.get(txn)?.(sig, pre);
}

let announce: ((sig: WritableSignal<unknown>) => void) | null = null;

/**
 * @internal Run `fn` as a writer no transaction records. No transaction is active inside it, and
 * each signal a transaction would have recorded for a write made here is passed to `seen` instead.
 * A transaction entered inside `fn` records as usual.
 */
export function writeOutsideTransactions<R>(
  seen: (sig: WritableSignal<unknown>) => void,
  fn: () => R,
): R {
  const recorder = swapRecorder(null);
  const outer = announce;
  announce = seen;
  try {
    return fn();
  } finally {
    announce = outer;
    swapRecorder(recorder);
  }
}

const declared = new WeakMap<WritableSignal<unknown>, RecordOptions>();
const silent = new WeakSet<object>();
const wrapped = new WeakMap<object, WritableSignal<unknown>>();

/**
 * @internal The signal recorded for writes through `sig`: a `transactional` wrapper's source,
 * else `sig` itself.
 */
export function recordTargetOf(sig: object): object {
  return wrapped.get(sig) ?? sig;
}

/** @internal Writes through `from` are recorded against `to` (see `recordTargetOf`). */
export function mapRecordTarget(
  from: object,
  to: WritableSignal<unknown>,
): void {
  wrapped.set(from, to);
}

/** @internal How `recordWrite` records this signal (a store root declares its merge). */
export function declareRecordOptions(
  sig: WritableSignal<unknown>,
  opt: RecordOptions,
): void {
  declared.set(sig, opt);
}

/**
 * @internal This signal's writes are recorded elsewhere: by itself (a forwarding signal records
 * its source) or upstream (a store node's write reaches the root, which records). `recordWrite`
 * skips it, so a chain of forwarders records exactly one target.
 */
export function recordsElsewhere(sig: object): void {
  silent.add(sig);
}

/** @internal Whether `sig`'s writes are recorded elsewhere (see `recordsElsewhere`). */
export function isRecordedElsewhere(sig: object): boolean {
  return silent.has(sig);
}

/** @internal Record `sig` into the active transaction, if any, before writing it. */
export function recordWrite(sig: WritableSignal<unknown>): void {
  if (silent.has(sig)) return;
  if (active) active.record(sig, declared.get(sig));
  else announce?.(sig);
}

/**
 * Wraps a writable (or mutable) signal so its writes are recorded in the active transaction
 * before they land: an abort inside `startTransaction` then undoes them. Reads, `set`, `update`
 * (and `mutate` / `inline` for a mutable signal) behave as on `sig`; writes made directly on
 * `sig` stay unrecorded.
 */
export function transactional<T>(sig: MutableSignal<T>): MutableSignal<T>;
export function transactional<T>(sig: WritableSignal<T>): WritableSignal<T>;
export function transactional<T>(
  sig: WritableSignal<T> | MutableSignal<T>,
): WritableSignal<T> | MutableSignal<T> {
  const target = sig as WritableSignal<unknown>;
  const out = writeFace(sig, { before: () => recordWrite(target) });
  recordsElsewhere(out);
  wrapped.set(out, target);
  return out;
}
