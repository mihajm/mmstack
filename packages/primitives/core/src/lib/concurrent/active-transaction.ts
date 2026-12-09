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
