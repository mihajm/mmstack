import {
  computed,
  signal,
  type Signal,
  type WritableSignal,
} from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { createTransaction } from '../concurrent/transaction';
import { derived } from '../derived';
import { mutable, type MutableSignal } from '../mutable';
import { extendStore, mutableStore, store, toStore } from './store';
import { asReadonlyStore, inline, mutate } from './store-fns';
import type { MutableSignalStore, SignalStore } from './types';

const inCtx = <T>(fn: () => T): T => TestBed.runInInjectionContext(fn);

type Doc = {
  user: { name: string; tags: string[] };
  count: number;
  mutate?: number;
};
const doc = (): Doc => ({ user: { name: 'a', tags: ['x'] }, count: 1 });

describe('asReadonlyStore', () => {
  it('gives a view that follows the store and cannot write it', () => {
    const state = inCtx(() => store(doc()));
    const view = asReadonlyStore(state);

    state.user.name.set('b');

    expect(view.user.name()).toBe('b');
    expect(view()).toBe(state());
    (view.user.name as unknown as WritableSignal<string>).set('c');
    expect(state.user.name()).toBe('b');
  });

  it('takes a node below the root, an array node and a mutable store', () => {
    const state = inCtx(() => mutableStore(doc()));

    expect(asReadonlyStore(state.user).name()).toBe('a');
    expect(asReadonlyStore(state.user.tags)[0]()).toBe('x');
    expect(asReadonlyStore(state.user.tags).length()).toBe(1);
    expect(asReadonlyStore(state.count)()).toBe(1);
  });

  it('takes an extended store, both layers of it', () => {
    const base = inCtx(() => store(doc()));
    const scope = inCtx(() => extendStore(base, { draft: '' }));
    const view = asReadonlyStore(scope);

    base.count.set(2);
    scope.draft.set('hi');

    expect(view.count()).toBe(2);
    expect(view.draft()).toBe('hi');
  });

  it('has the type of the view', () => {
    const state = inCtx(() => store(doc()));
    expectTypeOf(asReadonlyStore(state)).toEqualTypeOf<SignalStore<Doc>>();
    expectTypeOf(asReadonlyStore(state.user.name)).toEqualTypeOf<
      SignalStore<string>
    >();
    expectTypeOf(asReadonlyStore(state)).toExtend<Signal<Doc>>();
  });
});

describe.each(['mutate', 'inline'] as const)('%s', (kind) => {
  const change = <T extends object>(
    target: MutableSignal<T>,
    fn: (value: T) => void,
  ) =>
    kind === 'inline'
      ? inline(target, (value) => fn(value))
      : mutate(target, (value) => {
          fn(value);
          return value;
        });

  it('changes a node in place and tells its readers', () => {
    const state = inCtx(() => mutableStore(doc()));
    const before = state.user();
    let runs = 0;
    const name = computed(() => {
      runs++;
      return state.user().name;
    });
    name();

    change(state.user, (user) => {
      user.name = 'b';
    });

    expect(name()).toBe('b');
    expect(runs).toBe(2);
    expect(state.user()).toBe(before);
  });

  it('takes an extended store and a mutable signal', () => {
    const base = inCtx(() => mutableStore(doc()));
    const scope = inCtx(() => extendStore(base, { draft: { text: '' } }));
    change(scope, (value) => {
      value.count = 5;
    });
    expect(base.count()).toBe(5);

    const plain = mutable({ n: 1 });
    change(plain, (value) => {
      value.n = 2;
    });
    expect(plain()).toEqual({ n: 2 });
  });

  it('is taken back with its transaction, as the inline one is', () => {
    const run = (write: (state: MutableSignalStore<Doc>) => void) => {
      const state = inCtx(() => mutableStore(doc()));
      const transaction = createTransaction();
      transaction.enter(() => write(state));
      const written = structuredClone(state());
      const entries = transaction.entries().length;
      transaction.restore();
      return { written, entries, restored: state() };
    };
    const edit = (user: Doc['user']) => {
      user.name = 'c';
    };
    const inlined = run((state) => state.user.inline(edit));
    expect(inlined.entries).toBe(1);
    expect(inlined.written.user.name).toBe('c');
    expect(inlined.restored).toEqual(doc());
    expect(run((state) => change(state.user, edit))).toEqual(inlined);
  });
});

describe('the store itself goes through the functions', () => {
  it('a child and a derivation of a mutable store write in place', () => {
    const state = inCtx(() => mutableStore(doc()));
    const user = state.user();
    derived(state.user, 'name').set('d');
    state.user.tags[0].set('y');
    expect(state.user()).toBe(user);
    expect(user).toEqual({ name: 'd', tags: ['y'] });
  });

  it('a store on a source with no method of those names has none', () => {
    const state = inCtx(() => toStore(signal(doc())));
    expect(() =>
      mutate(state as unknown as MutableSignal<Doc>, (v) => v),
    ).toThrow(TypeError);
  });
});
