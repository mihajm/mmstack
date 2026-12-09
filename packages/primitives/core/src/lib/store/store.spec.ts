import { computed, effect, Injector, isSignal, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import {
  isStore,
  isStoreReservedKey,
  PROXY_CACHE_TOKEN,
  PROXY_CLEANUP_TOKEN,
  STORE_SHARED_GLOBALS,
  STORE_SHARED_OPTIONS,
} from './internals';
import { isMutable, mutable } from '../mutable';
import { isLeaf } from './leaf';
import { isOpaque, OPAQUE, opaque, setOpaqueSymbol } from './opaque';
import { extendStore, mutableStore, store, toStore } from './store';

describe('store', () => {
  let injector: Injector;

  beforeEach(() => {
    TestBed.runInInjectionContext(() => {
      injector = TestBed.inject(Injector);
    });
  });

  it('should create a store', () => {
    const src = { a: 1 };
    const s = store(src, {
      injector,
    });
    expect(s).toBeDefined();
    expect(s()).toBe(src);
  });

  it('should support deep reactivity', () => {
    const src = { a: { b: 1 } };
    const s = store(src, { injector });
    expect(s().a.b).toBe(1);
    s.a.b.set(2);
    expect(s().a.b).toBe(2);
    expect(s()).not.toBe(src);
    expect(s()).toEqual({ a: { b: 2 } });
  });

  it('should support mutable reactivity', () => {
    const src = { a: { b: 1 } };
    const s = mutableStore(src, {
      injector,
    });
    expect(s().a.b).toBe(1);
    s.a.b.set(2);
    expect(s().a.b).toBe(2);
    expect(s()).toBe(src);
    expect(s()).toEqual({ a: { b: 2 } });
  });

  it('should return signals', () => {
    const src = { a: 1 };
    const s = store(src, { injector });
    expect(s.a).toBeDefined();
    expect(isSignal(s.a)).toBe(true);
  });

  it('signal reflection does not evaluate a throwing leaf or prevent a consumer from recovering', () => {
    const first = new Error('first');
    const second = new Error('second');
    const current = signal<{ readonly value: string }>({ value: 'initial' });
    const parent = store({}, { injector });
    const scoped = extendStore(parent, current);
    const leaf = scoped.value;
    const observed = computed(() => {
      expect(isSignal(leaf)).toBe(true);
      // Signal methods are reflective properties too: inspecting one must not evaluate the leaf.
      expect(typeof leaf.asReadonly).toBe('function');
      return leaf();
    });

    expect(observed()).toBe('initial');

    current.set({
      get value(): string {
        throw first;
      },
    });
    expect(() => observed()).toThrow(first);

    current.set({
      get value(): string {
        throw second;
      },
    });
    expect(() => observed()).toThrow(second);

    current.set({ value: 'recovered' });
    expect(observed()).toBe('recovered');
  });

  it('a leaf that throws on its first evaluation subscribes and recovers in the same consumer', () => {
    const first = new Error('first');
    const second = new Error('second');
    const current = signal<{ readonly value: string }>({
      get value(): string {
        throw first;
      },
    });
    const parent = store({}, { injector });
    const scoped = extendStore(parent, current);
    const leaf = scoped.value;
    const observed = computed(() => leaf());

    expect(() => observed()).toThrow(first);

    current.set({
      get value(): string {
        throw second;
      },
    });
    expect(() => observed()).toThrow(second);

    current.set({ value: 'recovered' });
    expect(observed()).toBe('recovered');
  });

  it('a deep path recovers when its intermediate node throws on the first evaluation', () => {
    const first = new Error('first');
    const current = signal<{ readonly branch: { readonly value: string } }>({
      get branch(): { readonly value: string } {
        throw first;
      },
    });
    const scoped = extendStore(store({}, { injector }), current);
    const observed = computed(() => scoped.branch.value());

    expect(() => observed()).toThrow(first);

    current.set({ branch: { value: 'recovered' } });
    expect(observed()).toBe('recovered');
  });

  it('noUnionLeaves waits for a successful first leaf classification and recovers from a throw', () => {
    const first = new Error('first');
    const current = signal<{ readonly value: string }>({
      get value(): string {
        throw first;
      },
    });
    const scoped = extendStore(
      store({}, { injector, noUnionLeaves: true }),
      current,
    );
    const leaf = scoped.value;
    const observed = computed(() => isLeaf(leaf));

    expect(() => observed()).toThrow(first);

    current.set({ value: 'recovered' });
    expect(observed()).toBe(true);

    // The promised stable-shape fast path is constant after its first successful classification.
    current.set({ value: 'still-a-leaf' });
    expect(observed()).toBe(true);
  });

  it('should support key iteration', () => {
    const src = { a: 1, b: 2 };
    const s = store(src, { injector });
    const keys = Object.keys(s);
    expect(keys).toEqual(['a', 'b']);
  });

  it('should support key in object', () => {
    const src = { a: 1, b: 2 };
    const s = store(src, { injector });
    expect('a' in s).toBe(true);
    expect('c' in s).toBe(false);
  });

  it('should return false from `in` over a primitive-valued leaf without throwing', () => {
    const src = { num: 5, str: 'x', bool: true };
    const s = store(src, { injector });
    expect('anything' in s.num).toBe(false);
    expect('anything' in s.str).toBe(false);
    expect('anything' in s.bool).toBe(false);
  });

  it('should answer isMutable over a primitive-valued leaf without throwing', () => {
    const src = { num: 5 };
    const s = store(src, { injector });
    expect(isMutable(s.num as any)).toBe(false);
  });

  it('should keep `in` forwarding over an object-valued node', () => {
    const src = { obj: { a: 1 } };
    const s = store(src, { injector });
    expect('a' in s.obj).toBe(true);
    expect('missing' in s.obj).toBe(false);
  });

  it('should suport getOwnPropertyDescriptor', () => {
    const src = { a: 1 };
    const s = store(src, { injector });
    const descriptor = Object.getOwnPropertyDescriptor(s, 'a');
    expect(descriptor).toBeDefined();
    expect(descriptor?.enumerable).toBe(true);
    expect(descriptor?.configurable).toBe(true);
  });

  it('should return stable computations', () => {
    const src = { a: 1 };
    const s = store(src, { injector });
    const a1 = s.a;
    const a2 = s.a;
    expect(a1).toBe(a2);
  });

  it('should return a new readonly store when asReadonlyStore is called', () => {
    const src = { a: 1 };
    const s = store(src, { injector });
    const readonly = s.asReadonlyStore();
    expect(readonly).not.toBe(s);

    // setter exists but is noop
    (readonly.a as any).set(2);
    expect(readonly.a()).toBe(1);
  });

  it('should support arrays as leaves, array access', () => {
    const src = { a: [1, 2, 3] };
    const s = store(src, { injector });
    expect(s().a).toEqual([1, 2, 3]);
    s.a.set([1, 2, 3, 4]);
    expect(s().a).toEqual([1, 2, 3, 4]);
  });

  it('should support deep array signals', () => {
    const src = { a: [{ id: 1 }, { id: 2 }] };
    const s = store(src, { injector });

    // Access index signal
    const first = s.a[0];
    expect(isSignal(first)).toBe(true);
    expect(first()).toEqual({ id: 1 });

    // Access nested property signal
    expect(s.a[0].id()).toBe(1);

    // Reactivity
    s.a.update((arr) => [...arr, { id: 3 }]);
    expect(s.a[2].id()).toBe(3);
  });

  it('should support array iteration', () => {
    const src = { a: [1, 2, 3] };

    const s = store(src, { injector });

    let i = 0;
    for (const val of s.a) {
      expect(isSignal(val)).toBe(true);
      expect(val()).toBe(src.a[i++]);
    }
  });

  describe('array <-> record union flips (route-forward)', () => {
    it('a record node flips to an array and routes as an array afterwards', () => {
      const s = store(
        { v: { x: 1 } as Record<string, number> | number[] },
        { injector },
      );
      expect((s.v as any).x()).toBe(1);

      s.v.set([10, 20]);

      expect(s.v()).toEqual([10, 20]);
      expect((s.v as any).length()).toBe(2);
      expect((s.v as any)[0]()).toBe(10);
      expect((s.v as any)[1]()).toBe(20);

      const collected: number[] = [];
      for (const el of s.v as any) collected.push(el());
      expect(collected).toEqual([10, 20]);

      expect(Object.getPrototypeOf(s.v)).toBe(Array.prototype);
      expect(Object.keys(s.v)).toEqual(['0', '1']);
    });

    it('an array node flips to a record and routes as a record afterwards', () => {
      const s = store(
        { v: [1, 2] as number[] | Record<string, number> },
        { injector },
      );
      expect((s.v as any).length()).toBe(2);
      expect((s.v as any)[0]()).toBe(1);

      s.v.set({ a: 9 });

      expect(s.v()).toEqual({ a: 9 });
      expect((s.v as any).a()).toBe(9);
      expect(Object.getPrototypeOf(s.v)).toBe(Object.prototype);
      expect(Object.keys(s.v)).toEqual(['a']);
    });

    it('tracks the kind flip reactively inside a computed', () => {
      const s = store(
        { v: { x: 1 } as Record<string, number> | number[] },
        { injector },
      );
      const kind = computed(() => (Array.isArray(s.v()) ? 'array' : 'record'));

      expect(kind()).toBe('record');
      s.v.set([1]);
      expect(kind()).toBe('array');
    });

    it('a write through a child cached BEFORE a record→array flip keeps the array an array', () => {
      const s = store(
        { v: { 0: 'a' } as Record<string, string> | string[] },
        { injector },
      );
      const el = (s.v as any)[0]; // cached while v is a RECORD
      expect(el()).toBe('a');

      s.v.set(['a', 'b']); // flip
      expect(el()).toBe('a'); // the cached child reads the new shape

      el.set('z'); // ...and writes it shape-correctly
      expect(Array.isArray(s().v)).toBe(true);
      expect(s().v).toEqual(['z', 'b']);
    });

    it('object|null union: a child cached while present reads undefined after nulling (no throw)', () => {
      const s = store({ u: { n: 1 } as { n: number } | null }, { injector });
      const n = (s.u as any).n; // cached while u is a record
      expect(n()).toBe(1);

      s.u.set(null);
      expect(n()).toBeUndefined();

      s.u.set({ n: 7 }); // and comes back to life when the record returns
      expect(n()).toBe(7);
    });

    it('mutable union leaf: a child that becomes an object after build still propagates in-place parent mutations', () => {
      const m = mutableStore(
        { a: { b: 1 as number | { c: number } } },
        { injector },
      );
      const b = (m.a as any).b; // cached while b is a PRIMITIVE
      b.set({ c: 1 });

      const seen = computed(() => (b() as { c: number }).c);
      expect(seen()).toBe(1);

      m.inline((v) => {
        (v.a.b as { c: number }).c = 5; // in-place parent-level mutation
      });
      expect(seen()).toBe(5); // the child re-notified despite the stable reference
    });
  });

  describe('dynamic property creation', () => {
    it('adds a property that did not exist on the object', () => {
      const s = store({} as { a?: number }, { injector });
      expect(isSignal(s.a)).toBe(true);
      expect(s.a()).toBeUndefined();
      s.a.set(5);
      expect(s()).toEqual({ a: 5 });
      expect(s.a()).toBe(5);
    });

    it('the newly created subsignal is reactive', () => {
      const s = store({} as Record<string, number>, { injector });
      s['x'].set(1);
      expect(s['x']()).toBe(1);
      s['x'].set(2);
      expect(s['x']()).toBe(2);
    });

    it('adds a nested property to an existing (empty) object', () => {
      const s = store({ a: {} as Record<string, number> }, { injector });
      s.a['x'].set(5);
      expect(s().a).toEqual({ x: 5 });
      expect(s.a['x']()).toBe(5);
    });

    it('mutableStore adds a new property in place', () => {
      const src = {} as { a?: number };
      const s = mutableStore(src, { injector });
      s.a.set(5);
      expect(s()).toBe(src);
      expect(src).toEqual({ a: 5 });
    });

    it('a newly added key shows up in ownKeys', () => {
      const s = store({} as Record<string, number>, { injector });
      s['a'].set(1);
      expect(Object.keys(s)).toContain('a');
    });
  });

  describe('vivify', () => {
    it('is off by default — a deep write through null is dropped', () => {
      const s = store({ a: null as { b: number } | null }, { injector });
      s.a.b.set(2);
      expect(s().a).toBeNull();
    });

    it('reads through a null path without throwing', () => {
      const s = store({ a: null as { b: number } | null }, { injector });
      expect(s.a.b()).toBeUndefined();
    });

    it("creates a missing object with vivify: 'auto'", () => {
      const s = store(
        { a: null as { b: number } | null },
        { injector, vivify: 'auto' },
      );
      s.a.b.set(2);
      expect(s()).toEqual({ a: { b: 2 } });
    });

    it("creates nested containers through undefined with vivify: 'auto'", () => {
      const s = store({} as { a?: { b?: { c: number } } }, {
        injector,
        vivify: 'auto',
      });
      s.a.b.c.set(3);
      expect(s()).toEqual({ a: { b: { c: 3 } } });
    });

    it("creates an array for a numeric key with vivify: 'auto'", () => {
      const s = store(
        { a: null as number[] | null },
        { injector, vivify: 'auto' },
      );
      s.a[0].set(5);
      expect(Array.isArray(s().a)).toBe(true);
      expect(s().a).toEqual([5]);
    });

    it('vivifies a mutableStore in place (root reference preserved)', () => {
      const src = { a: null as { b: number } | null };
      const s = mutableStore(src, { injector, vivify: 'auto' });
      s.a.b.set(2);
      expect(s()).toBe(src);
      expect(src.a).toEqual({ b: 2 });
    });

    it("uses the option for genuinely-unknown levels (vivify: 'object')", () => {
      const s = store(
        { a: null as Record<string, number> | null },
        { injector, vivify: 'object' },
      );
      s.a['x'].set(5);
      expect(s().a).toEqual({ x: 5 });
    });

    it('re-creates a nulled object node as an object (known shape is cached)', () => {
      const s = store(
        { a: { b: 1 } as { b: number } | null },
        { injector, vivify: 'auto' },
      );
      expect(s.a.b()).toBe(1); // establish the derivation while `a` is an object
      s.a.set(null);
      expect(s().a).toBeNull();
      s.a.b.set(2); // write through the now-null path
      expect(s().a).toEqual({ b: 2 });
    });

    it("honours a known array shape even when the option is 'object'", () => {
      const s = store(
        { a: [1, 2, 3] as number[] | null },
        { injector, vivify: 'object' },
      );
      expect(s.a[0]()).toBe(1); // establish array derivations while `a` is an array
      s.a.set(null);
      s.a[0].set(9);
      expect(Array.isArray(s().a)).toBe(true);
      expect(s().a).toEqual([9]);
    });
  });

  describe('proxy cache / cleanup', () => {
    it('returns a stable proxy for nested paths', () => {
      const s = store({ a: { b: 1 } }, { injector });
      expect(s.a).toBe(s.a);
      expect(s.a.b).toBe(s.a.b);
    });

    it('does not share cached child proxies across independent stores', () => {
      const s1 = store({ a: 1 }, { injector });
      const s2 = store({ a: 1 }, { injector });
      expect(s1.a).not.toBe(s2.a);
    });
  });

  describe('shared options (STORE_SHARED_OPTIONS) + shared globals', () => {
    it('exposes its resolved options via the symbol, with the injector-scoped cache/registry', () => {
      const s = store(
        { a: 1 },
        { injector, vivify: 'auto', noUnionLeaves: true },
      );
      const opts = (s as any)[STORE_SHARED_OPTIONS];
      expect(opts.injector).toBe(injector);
      expect(opts.vivify).toBe('auto');
      expect(opts.noUnionLeaves).toBe(true);
      // the cache + registry are the injector-scoped singletons (not module globals)
      expect(opts[STORE_SHARED_GLOBALS].cache).toBe(
        injector.get(PROXY_CACHE_TOKEN),
      );
      expect(opts[STORE_SHARED_GLOBALS].registry).toBe(
        injector.get(PROXY_CLEANUP_TOKEN),
      );
    });

    it('defaults vivify/noUnionLeaves to false when unset', () => {
      const opts = (store({ a: 1 }, { injector }) as any)[STORE_SHARED_OPTIONS];
      expect(opts.vivify).toBe(false);
      expect(opts.noUnionLeaves).toBe(false);
    });

    it('child nodes inherit the parent shared globals (one cache/registry for the whole tree)', () => {
      const s = store({ a: { b: 1 } }, { injector });
      const root = (s as any)[STORE_SHARED_OPTIONS][STORE_SHARED_GLOBALS];
      const child = (s.a as any)[STORE_SHARED_OPTIONS][STORE_SHARED_GLOBALS];
      expect(child.cache).toBe(root.cache);
      expect(child.registry).toBe(root.registry);
    });
  });

  describe('opaque', () => {
    it('treats an opaque object as a leaf, not a child store', () => {
      const inner = opaque({ a: 1, b: 2 });
      const s = store({ config: inner }, { injector });

      expect(isSignal(s.config)).toBe(true);
      expect(s.config()).toEqual({ a: 1, b: 2 });
      // returned whole — same identity, never re-proxied/cloned
      expect(s.config()).toBe(inner);
    });

    it('deep-proxies a non-opaque sibling but not the opaque one', () => {
      const s = store(
        { plain: { a: 1 }, blob: opaque({ a: 1 }) },
        { injector },
      );
      // plain object descends to a child store (set on a nested signal)
      s.plain.a.set(9);
      expect(s().plain.a).toBe(9);
      // opaque object has no child-store key reachable for descent
      expect(s.blob()).toEqual({ a: 1 });
    });

    it('replaces the whole value via set', () => {
      const s = store({ config: opaque({ a: 1 }) }, { injector });
      s.config.set(opaque({ a: 9 }));
      expect(s.config()).toEqual({ a: 9 });
      expect(s().config).toEqual({ a: 9 });
    });

    it('keeps the brand non-enumerable', () => {
      const o = opaque({ a: 1, b: 2 });
      expect(Object.keys(o)).toEqual(['a', 'b']);
      expect({ ...o }).toEqual({ a: 1, b: 2 });
      expect(Object.getOwnPropertyDescriptor(o, OPAQUE)?.enumerable).toBe(
        false,
      );
    });

    it('is idempotent', () => {
      const o = { a: 1 };
      const once = opaque(o);
      expect(() => opaque(once)).not.toThrow();
      expect(opaque(once)).toBe(o);
      expect(Object.keys(o)).toEqual(['a']);
    });

    it('isOpaque identifies opaque objects', () => {
      const o = opaque({ a: 1 });
      expect(OPAQUE in o).toBe(true);
      expect(isOpaque(o)).toBe(true);
      expect(isOpaque({})).toBe(false);
    });

    describe('setOpaqueSymbol', () => {
      const MINE = Symbol.for('store.spec/opaque');
      let previous: symbol;

      beforeEach(() => {
        previous = setOpaqueSymbol(MINE);
      });
      afterEach(() => {
        setOpaqueSymbol(OPAQUE);
      });

      it('returns the previous marker, which is the built-in one by default', () => {
        expect(previous).toBe(OPAQUE);
        expect(setOpaqueSymbol(MINE)).toBe(MINE);
      });

      it('opaque() writes the swapped symbol instead of the built-in one', () => {
        const o = opaque({ a: 1 });
        expect(MINE in o).toBe(true);
        expect(OPAQUE in o).toBe(false);
        expect(Object.getOwnPropertyDescriptor(o, MINE)?.enumerable).toBe(
          false,
        );
        expect(isOpaque(o)).toBe(true);
      });

      it('an object pre-stamped with the swapped symbol is a leaf without calling opaque()', () => {
        const stamped = { a: 1, b: { c: 2 }, [MINE]: true as const };
        expect(isOpaque(stamped)).toBe(true);

        const s = store({ blob: stamped, plain: { a: 1 } }, { injector });
        expect(isSignal(s.blob)).toBe(true);
        expect(isLeaf(s.blob)).toBe(true);
        expect(s.blob()).toBe(stamped);
        expect(s().blob).toBe(stamped);
        // sibling plain object still descends
        s.plain.a.set(9);
        expect(s().plain.a).toBe(9);
      });

      it('only recognises the marker when its value is true', () => {
        expect(isOpaque({ [MINE]: 'yes' })).toBe(false);
        expect(isOpaque({ [MINE]: false })).toBe(false);
      });

      it('values marked under the built-in symbol are no longer opaque after a swap', () => {
        // the compile-time brand still says leaf; only the runtime routing changes
        const stale = { a: 1, [OPAQUE]: true } as { a: number };
        expect(isOpaque(stale)).toBe(false);
        const s = store({ v: stale }, { injector });
        expect(isLeaf(s.v)).toBe(false);
        expect(isSignal(s.v.a)).toBe(true);
      });

      it('restoring the previous marker brings the built-in behaviour back', () => {
        setOpaqueSymbol(previous);
        const o = opaque({ a: 1 });
        expect(OPAQUE in o).toBe(true);
        expect(MINE in o).toBe(false);
        expect(isOpaque(o)).toBe(true);
      });
    });
  });

  describe('isLeaf', () => {
    it('primitives are leaves; substores are not (but stay stores)', () => {
      const s = store({ name: 'Ada', user: { city: 'London' } }, { injector });
      expect(isLeaf(s.name)).toBe(true);
      expect(isLeaf(s.user)).toBe(false);
      expect(isStore(s.user)).toBe(true);
    });

    it('marks nested leaves', () => {
      const s = store({ user: { name: 'Ada', age: 36 } }, { injector });
      expect(isLeaf(s.user.name)).toBe(true);
      expect(isLeaf(s.user.age)).toBe(true);
    });

    it('arrays are not leaves; primitive elements are, object elements are not', () => {
      const s = store({ nums: [1, 2, 3], objs: [{ id: 1 }] }, { injector });
      expect(isLeaf(s.nums)).toBe(false);
      expect(isLeaf(s.nums[0])).toBe(true);
      expect(isLeaf(s.objs[0])).toBe(false);
    });

    it('treats Date, RegExp and opaque objects as leaves', () => {
      const s = store(
        { d: new Date(), r: /x/, c: opaque({ a: 1 }) },
        { injector },
      );
      expect(isLeaf(s.d)).toBe(true);
      expect(isLeaf(s.r)).toBe(true);
      expect(isLeaf(s.c)).toBe(true);
    });

    it('opaque wins over arrays — an opaque array is a whole leaf, not an array store', () => {
      const arr = opaque([1, 2, 3]);
      const s = store({ tags: arr }, { injector });
      expect(isLeaf(s.tags)).toBe(true);
      expect(s.tags()).toBe(arr); // returned whole
      expect(Object.keys(s.tags)).toEqual([]); // not enumerated as an array store
    });

    it('null/undefined is a leaf only when vivification is off', () => {
      const off = store({ a: null as number | null }, { injector });
      expect(isLeaf(off.a)).toBe(true);

      const on = store(
        { a: null as { b: number } | null },
        { injector, vivify: true },
      );
      expect(isLeaf(on.a)).toBe(false);
    });

    it('tracks leaf-ness reactively as the value shape changes', () => {
      const s = store({ a: 5 as number | { x: number } }, { injector });
      expect(isLeaf(s.a)).toBe(true);
      s.a.set({ x: 1 });
      expect(isLeaf(s.a)).toBe(false);
      s.a.set(7);
      expect(isLeaf(s.a)).toBe(true);
    });

    it('treats bigint as a leaf', () => {
      const s = store({ n: 10n }, { injector });
      expect(isLeaf(s.n)).toBe(true);
    });

    it('noUnionLeaves resolves leaf-ness once (constant, no reactive switching)', () => {
      const s = store(
        { a: 5 as number | { x: number } },
        { injector, noUnionLeaves: true },
      );
      expect(isLeaf(s.a)).toBe(true);
      s.a.set({ x: 1 });
      // resolved once on the first probe and cached — keeps its first answer
      expect(isLeaf(s.a)).toBe(true);
    });

    it('preserves leaf behavior — read, write, stable ref (Option A)', () => {
      const s = store({ name: 'Ada' }, { injector });
      expect(s.name()).toBe('Ada');
      s.name.set('Grace');
      expect(s.name()).toBe('Grace');
      expect(s.name).toBe(s.name);
    });

    it('returns false for non-store values', () => {
      expect(isLeaf(5)).toBe(false);
      expect(isLeaf({})).toBe(false);
      expect(isLeaf(null)).toBe(false);
      expect(isLeaf(undefined)).toBe(false);
    });
  });

  describe('array element writes (copy-on-write)', () => {
    it('element set updates the element signal itself (immutable store)', () => {
      const src = { a: [1, 2, 3] };
      const s = store(src, { injector });
      expect(s.a[0]()).toBe(1);

      s.a[0].set(9);

      expect(s.a[0]()).toBe(9);
      expect(s().a).toEqual([9, 2, 3]);
      // copy-on-write: the caller's original array must not be mutated
      expect(src.a).toEqual([1, 2, 3]);
      expect(s().a).not.toBe(src.a);
    });

    it('element set notifies effects on the array node (immutable store)', () => {
      const s = store({ a: [1, 2, 3] }, { injector });
      let runs = 0;
      effect(
        () => {
          s.a();
          runs++;
        },
        { injector },
      );
      TestBed.tick();
      runs = 0;

      s.a[1].set(20);
      TestBed.tick();
      expect(runs).toBe(1);
      expect(s.a()).toEqual([1, 20, 3]);
    });

    it('nested object-in-array writes propagate both ways (immutable store)', () => {
      const s = store({ a: [{ id: 1 }, { id: 2 }] }, { injector });
      expect(s.a[0].id()).toBe(1);

      s.a[0].id.set(10);

      expect(s.a[0].id()).toBe(10);
      expect(s.a[0]()).toEqual({ id: 10 });
      expect(s().a).toEqual([{ id: 10 }, { id: 2 }]);
    });

    it('element set updates the element signal itself (mutable store)', () => {
      const src = { a: [1, 2, 3] };
      const s = mutableStore(src, { injector });
      expect(s.a[0]()).toBe(1);

      s.a[0].set(9);

      expect(s.a[0]()).toBe(9);
      expect(s().a).toEqual([9, 2, 3]);
      // mutable stores update in place by design
      expect(s().a).toBe(src.a);
    });

    it('element set notifies effects on the array node (mutable store)', () => {
      const s = mutableStore({ a: [1, 2, 3] }, { injector });
      let runs = 0;
      effect(
        () => {
          s.a();
          runs++;
        },
        { injector },
      );
      TestBed.tick();
      runs = 0;

      s.a[1].set(20);
      TestBed.tick();
      expect(runs).toBe(1);
      expect(s.a()).toEqual([1, 20, 3]);
    });
  });
});

describe('store: a member write of the value it already reads', () => {
  let injector: Injector;
  beforeEach(() => {
    injector = TestBed.inject(Injector);
  });

  it('changes nothing: the root stays the object it was and no reader of it runs', () => {
    const first = { a: 1, b: { c: 2 }, rows: ['r0', 'r1'] };
    const src = signal(first);
    const s = toStore(src, { injector }) as any;
    let runs = 0;
    const seen = computed(() => (runs++, src()));
    seen();
    s.a.set(1);
    s.b.c.set(2);
    s.rows[1].set('r1');
    seen();
    expect(src()).toBe(first);
    expect(runs).toBe(1);
    s.b.c.set(3);
    seen();
    expect(src()).toEqual({ a: 1, b: { c: 3 }, rows: ['r0', 'r1'] });
    expect(src().rows).toBe(first.rows);
    expect(runs).toBe(2);
  });

  it('a write under a missing or null container is dropped whole: nothing above it is copied or created', () => {
    const first = { n: null, rows: [{ name: 'a' }] } as {
      n: { x: string } | null;
      k?: { i: number };
      rows: { name: string }[];
    };
    const src = signal(first);
    const s = toStore(src, { injector }) as any;
    s.n.x.set('v');
    s.k.i.set(1);
    s.rows[5].name.set('x');
    expect(src()).toBe(first);
    expect(Object.keys(src())).toEqual(['n', 'rows']);
    expect(src().rows.length).toBe(1);
  });

  it('undefined written to a missing key makes no key; the record written with it does', () => {
    const src = signal<{ a: number; x?: undefined }>({ a: 0 });
    const s = toStore(src, { injector }) as any;
    s.x.set(undefined);
    expect(Object.hasOwn(src(), 'x')).toBe(false);
    s.set({ a: 0, x: undefined });
    expect(Object.hasOwn(src(), 'x')).toBe(true);
  });

  it('a mutable store still notifies for an in-place write of the same object', () => {
    const s = mutableStore({ b: { c: 1 } }, { injector });
    let runs = 0;
    const seen = computed(() => (runs++, s.b()));
    seen();
    s.b.mutate((b) => {
      b.c = 2;
      return b;
    });
    seen();
    expect(runs).toBe(2);
    expect(s.b.c()).toBe(2);
  });

  it('a write to a key named __proto__ is dropped: no own key, no prototype swap, no notify', () => {
    const first: Record<string, unknown> = { a: 0 };
    const src = signal(first);
    const s = toStore(src, { injector }) as any;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    s['__proto__'].set({ x: 1 });
    s['__proto__'].x.set(1);
    expect(error).toHaveBeenCalled();
    error.mockRestore();
    expect(src()).toBe(first);
    expect(Object.hasOwn(src(), '__proto__')).toBe(false);
    expect(Object.getPrototypeOf(src())).toBe(Object.prototype);
    expect(({} as { x?: number }).x).toBeUndefined();
  });

  it('a member named __proto__ reads nothing, also where the data holds it as an own key', () => {
    const src = signal(JSON.parse('{"__proto__":{"x":0},"a":0}'));
    const s = toStore(src, { injector }) as any;
    expect(s['__proto__']()).toBeUndefined();
    const bare = toStore(signal<Record<string, unknown>>({ a: 0 }), {
      injector,
    }) as any;
    expect(bare['__proto__']()).toBeUndefined();
  });

  it('a mutable store never writes through __proto__ into Object.prototype', () => {
    const src = mutable<Record<string, unknown>>({ a: 0 });
    const s = toStore(src, { injector }) as any;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    s['__proto__'].polluted.set(true);
    s['__proto__'].set({ polluted: true });
    error.mockRestore();
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
    expect(Object.getPrototypeOf(src())).toBe(Object.prototype);
    expect(Object.hasOwn(src(), '__proto__')).toBe(false);
  });
});

describe('reserved keys', () => {
  it('names exactly the keys a record node answers itself instead of routing to a child', () => {
    const seed: Record<string, number> = {
      set: 1,
      update: 2,
      mutate: 3,
      inline: 4,
      asReadonly: 5,
      extend: 6,
      asReadonlyStore: 7,
      plain: 8,
    };
    const s = TestBed.runInInjectionContext(() => store(seed));
    for (const key of Object.keys(seed)) {
      const answered = !isStore((s as unknown as Record<string, unknown>)[key]);
      expect(answered, key).toBe(isStoreReservedKey(key));
    }
  });
});
