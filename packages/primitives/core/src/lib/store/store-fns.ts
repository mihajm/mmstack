import { type MutableSignal } from '../mutable';
import { STORE_INLINE, STORE_MUTATE, STORE_READONLY } from './internals';

type InPlace = {
  readonly [STORE_MUTATE]?: (updater: unknown) => void;
  readonly [STORE_INLINE]?: (updater: unknown) => void;
};

/**
 * A readonly view of a store. It follows every write of the store it was made from, and its
 * children are readonly as well.
 *
 * @example
 * const state = store({ user: { name: 'Alice' } });
 * const view = asReadonlyStore(state);
 *
 * view.user.name(); // 'Alice'
 * view.user.name.set; // type error: there is no `set`
 */
export function asReadonlyStore<TView>(store: {
  readonly [STORE_READONLY]: () => TView;
}): TView {
  return store[STORE_READONLY]();
}

/**
 * Changes the value of a mutable store node in place. The updater gets the current value, changes
 * it and returns it, and everything that reads the node is told, also when the reference is the
 * same. It takes a `mutable()` signal as well.
 *
 * @example
 * const settings = mutableStore({ notifications: { email: true } });
 *
 * mutate(settings.notifications, (n) => {
 *   n.email = false;
 *   return n;
 * });
 */
export function mutate<T>(
  target: MutableSignal<T>,
  updater: (value: NoInfer<T>) => NoInfer<T>,
): void {
  const own = (target as InPlace)[STORE_MUTATE];
  if (own) own(updater);
  else target.mutate(updater);
}

/**
 * The same as {@link mutate} for an updater that returns nothing.
 *
 * @example
 * inline(settings.notifications, (n) => {
 *   n.email = false;
 * });
 */
export function inline<T>(
  target: MutableSignal<T>,
  updater: (value: NoInfer<T>) => void,
): void {
  const own = (target as InPlace)[STORE_INLINE];
  if (own) own(updater);
  else target.inline(updater);
}
