import {
  computed,
  type CreateSignalOptions,
  isDevMode,
  signal,
  untracked,
  type ValueEqualityFn,
  type WritableSignal,
} from '@angular/core';
import { recordsElsewhere, recordWrite } from './concurrent/active-transaction';
import { isMutable, type MutableSignal } from './mutable';
import { mutate } from './store/store-fns';
import { toWritable } from './to-writable';
import {
  createVivify,
  isIndexProp,
  type Vivify,
  type VivifyFn,
  type WithVivify,
} from './util';

function createMutableArrayUpdater<T extends any[]>(
  source: MutableSignal<T>,
  index: number,
  vivifyFn: VivifyFn<T>,
) {
  return (next: T[number]) =>
    mutate(source, (cur) => {
      const vivified = vivifyFn(cur, index);
      if (vivified === null || vivified === undefined) return vivified;
      vivified[index] = next;
      return vivified as T;
    });
}

function createImmutableArrayUpdater<T extends any[]>(
  source: WritableSignal<T>,
  index: number,
  vivifyFn: VivifyFn<T>,
) {
  return (next: T[number]) =>
    source.update((cur) => {
      const vivified = vivifyFn(cur, index)?.slice();
      if (vivified === null || vivified === undefined) return vivified as T;
      vivified[index] = next;
      return vivified as T;
    });
}

function createMutableObjectUpdater<T extends object, TKey extends keyof T>(
  source: MutableSignal<T>,
  key: TKey,
  vivifyFn: VivifyFn<T>,
) {
  return (next: T[TKey]) =>
    mutate(source, (cur) => {
      const vivified = vivifyFn(cur, key);
      if (vivified === null || vivified === undefined) return vivified;
      vivified[key] = next;
      return vivified;
    });
}

function createImmutableObjectUpdater<T extends object, TKey extends keyof T>(
  source: WritableSignal<T>,
  key: TKey,
  vivifyFn: VivifyFn<T>,
) {
  return (next: T[TKey]) =>
    source.update((cur) => {
      const vivified = vivifyFn(cur, key);
      if (vivified === null || vivified === undefined) return vivified as T;
      return { ...vivified, [key]: next } as T;
    });
}

function createUpdaterFromSample<T, U>(
  source: WritableSignal<T> | MutableSignal<T>,
  key: PropertyKey,
  vivify: Vivify<T>,
  sample: T,
): (next: U) => void {
  // fast path for when vivification is off
  if (!vivify) {
    if (Array.isArray(sample) && typeof key === 'number') {
      const idx = key;
      return isMutable(source)
        ? (next: U) =>
            mutate(source as MutableSignal<any[]>, (cur) => {
              cur[idx] = next;
              return cur;
            })
        : (next: U) =>
            (source as WritableSignal<any[]>).update((cur) => {
              const copy = cur.slice();
              copy[idx] = next;
              return copy;
            });
    }

    return isMutable(source)
      ? (next: U) =>
          mutate(source as MutableSignal<any>, (cur) => {
            cur[key] = next;
            return cur;
          })
      : (next: U) =>
          (source as WritableSignal<any>).update((cur) => ({
            ...cur,
            [key]: next,
          }));
  }

  const present = sample !== null && sample !== undefined;
  const keyIsIndex = typeof key === 'number' || isIndexProp(key);

  let vivifyOpt: Vivify<T> = vivify;

  if (vivifyOpt === 'auto' || vivifyOpt === true) {
    vivifyOpt = (
      (present ? Array.isArray(sample) : keyIsIndex) ? 'array' : 'object'
    ) as Vivify<T>;
  }

  const vivifyFn = createVivify(vivifyOpt) as VivifyFn<any>;

  // a factory's result decides the shape, so route each immutable write on what it returned
  if (typeof vivifyOpt === 'function' && !isMutable(source))
    return (next: U) =>
      (source as WritableSignal<any>).update((cur) => {
        const vivified = vivifyFn(cur, key);
        if (vivified === null || vivified === undefined) return vivified;
        if (Array.isArray(vivified) && keyIsIndex) {
          const copy = vivified.slice();
          copy[key as number] = next;
          return copy;
        }
        return { ...vivified, [key]: next };
      });

  // Route to the array updater whenever the container is (or will be vivified as) an
  // array, so the updater and the created container agree on shape for a nullish source.
  const isArray =
    vivifyOpt === 'array'
      ? keyIsIndex
      : vivifyOpt === 'object'
        ? false
        : Array.isArray(sample) && typeof key === 'number';

  if (isArray)
    return isMutable(source)
      ? createMutableArrayUpdater(
          source as MutableSignal<any[]>,
          key as number,
          vivifyFn,
        )
      : createImmutableArrayUpdater(
          source as WritableSignal<any[]>,
          key as number,
          vivifyFn,
        );

  return isMutable(source)
    ? createMutableObjectUpdater(source, key, vivifyFn)
    : createImmutableObjectUpdater(source, key, vivifyFn);
}

/**
 * Selects the property updater once, on the first actual write. Construction must not sample the
 * source: a writable derivation may currently throw, and reads still need a child producer that can
 * subscribe and recover. The routing sample remains deliberately untracked, so deferring it adds no
 * dependency to the caller. With vivify off, a write while the source is `null`/`undefined` is
 * dropped (with a dev-mode warning) and selects nothing.
 */
function createUpdater<T, U>(
  source: WritableSignal<T> | MutableSignal<T>,
  key: PropertyKey,
  vivify: Vivify<T>,
): (next: U) => void {
  let update: ((next: U) => void) | undefined;
  return (next) => {
    const current = untracked(source);
    if (!vivify && (current === null || current === undefined)) {
      if (isDevMode())
        console.warn(
          `[@mmstack/primitives] derived: a write to "${String(key)}" was dropped because the source is ${current}. Pass { vivify } to create the missing container.`,
        );
      return;
    }
    update ??= createUpdaterFromSample(source, key, vivify, current);
    update(next);
  };
}

/**
 * Options for creating a derived signal using the full `derived` function signature.
 * @typeParam T - The type of the source signal's value (parent).
 * @typeParam U - The type of the derived signal's value (child).
 */
type CreateDerivedOptions<T, U> = CreateSignalOptions<U> & {
  /**
   * A function that extracts the derived value (`U`) from the source signal's value (`T`).
   */
  from: (v: T) => U;
  /**
   * A function that updates the source signal's value (`T`) when the derived signal's value (`U`) changes.
   * This establishes the two-way binding.
   */
  onChange: (newValue: U) => void;
};

/**
 * A `WritableSignal` that derives its value from another `WritableSignal` (the "source" signal).
 * It provides two-way binding: changes to the source signal update the derived signal, and
 * changes to the derived signal update the source signal.
 *
 * @typeParam T - The type of the source signal's value (parent).
 * @typeParam U - The type of the derived signal's value (child).
 */
export type DerivedSignal<T, U> = WritableSignal<U> & {
  /**
   * The function used to derive the derived signal's value from the source signal's value.
   * This is primarily for internal use and introspection.
   */
  from: (v: T) => U;
};

/**
 * Creates a `DerivedSignal` that derives its value from another `WritableSignal`.
 * This overload provides the most flexibility, allowing you to specify custom `from` and `onChange` functions.
 *
 * @typeParam T The type of the source signal's value.
 * @typeParam U The type of the derived signal's value.
 * @param source The source `WritableSignal`.
 * @param options An object containing the `from` and `onChange` functions, and optional signal options.
 * @returns A `DerivedSignal` instance.
 *
 * @example
 * ```ts
 * const user = signal({ name: 'John', age: 30 });
 * const name = derived(user, {
 * from: (u) => u.name,
 * onChange: (newName) => user.update((u) => ({ ...u, name: newName })),
 * });
 *
 * name.set('Jane'); // Updates the original signal
 * console.log(user().name); // Outputs: Jane
 * ```
 */
export function derived<T, U>(
  source: WritableSignal<T>,
  opt: CreateDerivedOptions<T, U>,
): DerivedSignal<T, U>;

/**
 * Creates a `DerivedSignal` that derives a property from an object held by the source signal.
 * This overload is a convenient shorthand for accessing object properties.
 *
 * @typeParam T The type of the source signal's value (must be an object).
 * @typeParam TKey The key of the property to derive.
 * @param source The source `WritableSignal` (holding an object).
 * @param key The key of the property to derive.
 * @param options Optional signal options for the derived signal. Also accepts a
 * {@link Vivify} `vivify` flag (off by default) that, when set, creates the missing
 * container instead of dropping a write made through a `null`/`undefined` source —
 * e.g. `derived(user, 'name', { vivify: 'object' })`. See {@link WithVivify}.
 * @returns A `DerivedSignal` instance.
 *
 * @example
 * ```ts
 * const user = signal({ name: 'John', age: 30 });
 * const name = derived(user, 'name');
 *
 * console.log(name()); // Outputs: John
 *
 * // Update the derived signal, which also updates the source
 * name.set('Jane');
 *
 * console.log(user().name); // Outputs: Jane
 * ```
 */
export function derived<T extends object, TKey extends keyof T>(
  source: MutableSignal<T>,
  key: TKey,
  opt?: CreateSignalOptions<T[TKey]> & WithVivify<T>,
): DerivedSignal<T, T[TKey]> & MutableSignal<T[TKey]>;

/**
 * Creates a `DerivedSignal` that derives a property from an object held by the source signal.
 * This overload is a convenient shorthand for accessing object properties.
 *
 * @typeParam T The type of the source signal's value (must be an object).
 * @typeParam TKey The key of the property to derive.
 * @param source The source `WritableSignal` (holding an object).
 * @param key The key of the property to derive.
 * @param options Optional signal options for the derived signal. Also accepts a
 * {@link Vivify} `vivify` flag (off by default) that, when set, creates the missing
 * container instead of dropping a write made through a `null`/`undefined` source —
 * e.g. `derived(user, 'name', { vivify: 'object' })`. See {@link WithVivify}.
 * @returns A `DerivedSignal` instance.
 *
 * @example
 * ```ts
 * const user = signal({ name: 'John', age: 30 });
 * const name = derived(user, 'name');
 *
 * console.log(name()); // Outputs: John
 *
 * // Update the derived signal, which also updates the source
 * name.set('Jane');
 *
 * console.log(user().name); // Outputs: Jane
 * ```
 */
export function derived<T extends object, TKey extends keyof T>(
  source: WritableSignal<T>,
  key: TKey,
  opt?: CreateSignalOptions<T[TKey]> & WithVivify<T>,
): DerivedSignal<T, T[TKey]>;

/**
 * Creates a `DerivedSignal` that derives its value from another `MutableSignal`.
 * Use mutuable signals with caution, but very useful for deeply nested structures.
 *
 * @typeParam T The type of the source signal's value.
 * @typeParam U The type of the derived signal's value.
 * @param source The source `WritableSignal`.
 * @param options An object containing the `from` and `onChange` functions, and optional signal options.
 * @returns A `DerivedSignal & MutableSignal` instance.
 *
 * @example
 * ```ts
 * const user = signal({ name: 'John', age: 30 });
 * const name = derived(user, {
 * from: (u) => u.name,
 * onChange: (newName) => user.update((u) => ({ ...u, name: newName })),
 * });
 *
 * name.set('Jane'); // Updates the original signal
 * console.log(user().name); // Outputs: Jane
 * ```
 */
export function derived<T, U>(
  source: MutableSignal<T>,
  optOrKey: CreateDerivedOptions<T, U> | keyof T,
  opt?: CreateSignalOptions<U> & WithVivify<T>,
): DerivedSignal<T, U> & MutableSignal<U>;

/**
 * Creates a `DerivedSignal` from an array, deriving an element by its index.
 * This overload is a convenient shorthand for accessing array elements.
 *
 * @typeParam T The type of the source signal's value (must be an array).
 * @param source The source `WritableSignal` (holding an array).
 * @param index The index of the element to derive.
 * @param options Optional signal options for the derived signal. Also accepts a
 * {@link Vivify} `vivify` flag (off by default) that, when set, creates the missing
 * container instead of dropping a write made through a `null`/`undefined` source —
 * e.g. `derived(user, 'name', { vivify: 'object' })`. See {@link WithVivify}.
 * @returns A `DerivedSignal` instance.
 *
 * @example
 * ```ts
 * const numbers = signal([1, 2, 3]);
 * const secondNumber = derived(numbers, 1);
 *
 * console.log(secondNumber()); // Outputs: 2
 *
 * // Update the derived signal, which also updates the source
 * secondNumber.set(5);
 *
 * console.log(numbers()); // Outputs: [1, 5, 3]
 * ```
 */
export function derived<T extends any[]>(
  source: WritableSignal<T>,
  index: number,
  opt?: CreateSignalOptions<T[number]> & WithVivify<T>,
): DerivedSignal<T, T[number]>;

export function derived<T, U>(
  source: WritableSignal<T> | MutableSignal<T>,
  optOrKey: CreateDerivedOptions<T, U> | keyof T,
  opt?: CreateSignalOptions<U> & WithVivify<T>,
): DerivedSignal<T, U> | (DerivedSignal<T, U> & MutableSignal<U>) {
  const vivify: Vivify<T> =
    typeof optOrKey === 'object' ? false : (opt?.vivify ?? false);

  // With vivification the source may legitimately be null/undefined
  const from =
    typeof optOrKey === 'object'
      ? optOrKey.from
      : vivify
        ? (v: T) => v?.[optOrKey] as U
        : (v: T) => v[optOrKey] as U;

  const onChange =
    typeof optOrKey === 'object'
      ? optOrKey.onChange
      : createUpdater(source, optOrKey, vivify);

  const rest = typeof optOrKey === 'object' ? { ...optOrKey, ...opt } : opt;

  const baseEqual = rest?.equal ?? Object.is;
  let cnt = 0;

  const equal: ValueEqualityFn<U> = isMutable(source)
    ? (a: U, b: U) => {
        if (cnt > 0) return false;
        return baseEqual(a, b);
      }
    : baseEqual;

  const sig = toWritable<U>(
    computed(() => from(source()), { ...rest, equal }),
    (newVal) => {
      // a transaction undoes the source; this signal follows it
      recordWrite(source as WritableSignal<unknown>);
      onChange(newVal);
    },
    undefined,
    { pure: false },
  ) as DerivedSignal<T, U> & MutableSignal<U>;

  sig.from = from;
  recordsElsewhere(sig);

  if (isMutable(source)) {
    sig.mutate = (updater) => {
      // before the updater: it writes in place, so a later record would snapshot the new value
      recordWrite(source as WritableSignal<unknown>);
      cnt++;
      try {
        sig.update(updater);
        untracked(sig);
      } finally {
        cnt--;
      }
    };

    sig.inline = (updater) => {
      sig.mutate((prev) => {
        updater(prev);
        return prev;
      });
    };
  }

  return sig;
}

/**
 * Creates a "fake" `DerivedSignal` from a simple value. This is useful for creating
 * `FormControlSignal` instances that are not directly derived from another signal.
 * The returned signal's `from` function will always return the initial value.
 *
 * @typeParam T -  This type parameter is not used in the implementation but is kept for type compatibility with `DerivedSignal`.
 * @typeParam U - The type of the signal's value.
 * @param initial - The initial value of the signal.
 * @returns A `DerivedSignal` instance.
 * @internal
 */
export function toFakeDerivation<T, U>(initial: U): DerivedSignal<T, U> {
  const sig = signal(initial) as DerivedSignal<T, U>;
  sig.from = () => initial;

  return sig;
}

/**
 * Creates a "fake" `DerivedSignal` from an existing `WritableSignal`. This is useful
 * for treating a regular `WritableSignal` as a `DerivedSignal` without changing its behavior.
 *  The returned signal's `from` function returns the current value of signal, using `untracked`.
 *
 * @typeParam T - This type parameter is not used in the implementation but is kept for type compatibility with `DerivedSignal`.
 * @typeParam U - The type of the signal's value.
 * @param initial - The existing `WritableSignal`.
 * @returns A `DerivedSignal` instance.
 * @internal
 */
export function toFakeSignalDerivation<T, U>(
  initial: WritableSignal<U>,
): DerivedSignal<T, U> {
  const sig = initial as DerivedSignal<T, U>;
  sig.from = () => untracked(initial);
  return sig;
}

/**
 * Type guard function to check if a given `WritableSignal` is a `DerivedSignal`.
 *
 * @typeParam T - The type of the source signal's value (optional, defaults to `any`).
 * @typeParam U - The type of the derived signal's value (optional, defaults to `any`).
 * @param sig - The `WritableSignal` to check.
 * @returns `true` if the signal is a `DerivedSignal`, `false` otherwise.
 */
export function isDerivation<T, U>(
  sig: WritableSignal<U>,
): sig is DerivedSignal<T, U> {
  return 'from' in sig;
}
