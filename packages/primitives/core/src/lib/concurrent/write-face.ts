import { type WritableSignal } from '@angular/core';
import { isMutable, type MutableSignal } from '../mutable';
import { inline, mutate } from '../store/store-fns';

/** @internal The write a face forwards. */
export type FaceWrite = 'set' | 'update' | 'mutate' | 'inline';

/** @internal What runs around a write made through a face. */
export type FaceHooks = {
  /** Runs before the write is forwarded. A throw refuses the write. */
  readonly before?: (write: FaceWrite) => void;
  /** Runs once the forwarded write has returned. */
  readonly after?: (write: FaceWrite) => void;
  /** Runs once the forwarded write has ended: `landed` is false when it threw. */
  readonly settled?: (write: FaceWrite, landed: boolean) => void;
};

/**
 * @internal A second form of `sig` whose writes run `hooks` around the write they forward. It
 * shares the reactive node of `sig`: one signal to the graph, with the same value and the same
 * equality. Writes made on `sig` itself run no hook.
 */
export function writeFace<T>(
  sig: MutableSignal<T>,
  hooks: FaceHooks,
): MutableSignal<T>;
export function writeFace<T>(
  sig: WritableSignal<T>,
  hooks: FaceHooks,
): WritableSignal<T>;
export function writeFace<T>(
  sig: WritableSignal<T> | MutableSignal<T>,
  hooks: FaceHooks,
): WritableSignal<T> | MutableSignal<T> {
  const through =
    <A>(write: FaceWrite, forward: (arg: A) => void) =>
    (arg: A): void => {
      hooks.before?.(write);
      let landed = false;
      try {
        forward(arg);
        landed = true;
      } finally {
        hooks.settled?.(write, landed);
      }
      hooks.after?.(write);
    };
  const face = Object.assign(() => sig(), {
    set: through<T>('set', (value) => sig.set(value)),
    update: through<(value: T) => T>('update', (fn) => sig.update(fn)),
    asReadonly: () => sig.asReadonly(),
  });
  // the reactive node, so the face is a signal to Angular as `sig` is
  const node = sig as unknown as Record<symbol, unknown>;
  for (const key of Object.getOwnPropertySymbols(sig))
    (face as unknown as Record<symbol, unknown>)[key] = node[key];
  if (isMutable(sig))
    Object.assign(face, {
      mutate: through<(value: T) => T>('mutate', (fn) => mutate(sig, fn)),
      inline: through<(value: T) => void>('inline', (fn) => inline(sig, fn)),
    });
  return face as unknown as WritableSignal<T>;
}
