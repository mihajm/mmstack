import { computed, type Signal, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { opSync } from './op-sync';
import { isSettled } from './is-settled';
import { extendStore, mutableStore, store, toStore } from './store';

type Doc = { a: number; b: number; list: { v: number }[] };
const START: Doc = { a: 0, b: 0, list: [{ v: 1 }] };

/** A document that refuses a set back while told to, so a write of a call that raised stays shown. */
const document = () => {
  let refuses = false;
  const doc = signal<Doc>(START, {
    equal: (x, y) => Object.is(x, y) || refuses,
  });
  return {
    doc,
    refuse: (on: boolean): void => {
      refuses = on;
    },
  };
};

const sync = (source: Parameters<typeof opSync<Doc>>[0], origin: string) => {
  let raises = false;
  let at = 0;
  const replica = opSync<Doc>(source, {
    origin,
    writer: origin,
    driver: () => ({ destroy: () => undefined }),
    clock: {
      next: () => {
        if (raises) throw new Error('no stamp');
        return { p: ++at, l: 0 };
      },
      observe: () => undefined,
    },
  } as never);
  return {
    replica,
    raise: (on: boolean): void => {
      raises = on;
    },
  };
};

/** Leaves a write shown that a call which raised could not take back. */
const leaveShown = (
  { doc, refuse }: ReturnType<typeof document>,
  s: ReturnType<typeof sync>,
): void => {
  expect(() =>
    s.replica.override(() => {
      doc.update((d) => ({ ...d, a: 1 }));
      s.raise(true);
      refuse(true);
    }),
  ).toThrow('no stamp');
  s.raise(false);
};

describe('isSettled', () => {
  const inContext = <T>(fn: () => T): T => TestBed.runInInjectionContext(fn);

  it('a store that is not synced is settled, at every node', () =>
    inContext(() => {
      const s = store(START);
      for (const node of [s, s.a, s.list[0].v, s.asReadonlyStore()])
        expect(isSettled(node)).toBe(true);
      expect(isSettled(mutableStore({ x: 1 }))).toBe(true);
      expect(isSettled(signal(1))).toBe(true);
      expect(isSettled(computed(() => 1))).toBe(true);
    }));

  it('is false while something is left shown, for every way to reach the document', () =>
    inContext(() => {
      const d = document();
      const s = toStore(d.doc);
      const extended = extendStore(s, { local: 1 });
      const asked = {
        'the synced signal': computed(() => isSettled(d.doc)),
        'the store': computed(() => isSettled(s)),
        'a node': computed(() => isSettled(s.a)),
        'a deep node': computed(() => isSettled(s.list[0].v)),
        'a readonly view': computed(() => isSettled(s.asReadonlyStore())),
        'a node of a readonly view': computed(() =>
          isSettled(s.asReadonlyStore().b),
        ),
        'an extended store': computed(() =>
          isSettled(extended as Signal<unknown>),
        ),
        'an inherited node of it': computed(() =>
          isSettled(extended.a as Signal<unknown>),
        ),
        'a readonly view of it': computed(() =>
          isSettled(extended.asReadonlyStore() as Signal<unknown>),
        ),
      };
      const all = () =>
        Object.fromEntries(Object.entries(asked).map(([k, v]) => [k, v()]));
      const each = (value: boolean) =>
        Object.fromEntries(Object.keys(asked).map((k) => [k, value]));

      // asked before there is a replica
      expect(all()).toEqual(each(true));
      const one = sync(d.doc, 'me');
      expect(all()).toEqual(each(true));
      leaveShown(d, one);
      expect(d.doc().a).toBe(1);
      expect(all()).toEqual(each(false));
      // asked for the first time meanwhile
      expect(isSettled(s)).toBe(false);

      d.refuse(false);
      one.replica.flush();
      expect(d.doc().a).toBe(0);
      expect(all()).toEqual(each(true));
      one.replica.destroy();
    }));

  it('a node of an extended store that is its own does not wait for the parent, and the store does', () =>
    inContext(() => {
      const d = document();
      const extended = extendStore(toStore(d.doc), { local: 1 });
      const one = sync(d.doc, 'me');
      leaveShown(d, one);
      expect(isSettled(extended.local as Signal<unknown>)).toBe(true);
      expect(isSettled(extended as Signal<unknown>)).toBe(false);
      one.replica.destroy();
    }));

  it('a replica made on an extended store answers for it, its views and both its layers', () =>
    inContext(() => {
      const d = document();
      const parent = toStore(d.doc);
      const extended = extendStore(parent, { local: 1 });
      const asked = [
        extended,
        extended.asReadonlyStore(),
        extended.a,
        extended.local,
        parent,
      ] as Signal<unknown>[];
      const can = computed(() => asked.map(isSettled));
      expect(can()).toEqual(asked.map(() => true));
      const one = sync(extended as never, 'me');
      leaveShown(d, one);
      expect(one.replica.settled()).toBe(false);
      expect(can()).toEqual(asked.map(() => false));
      one.replica.destroy();
      expect(can()).toEqual(asked.map(() => true));
    }));

  it('a driver that runs again sets the document right once it can be', () => {
    const d = document();
    let run = (): void => undefined;
    let raises = false;
    const replica = opSync(d.doc, {
      writer: 'me',
      driver: (r) => {
        run = r;
        return { destroy: () => undefined };
      },
      clock: {
        next: () => {
          if (raises) throw new Error('no stamp');
          return { p: 1, l: 0 };
        },
        observe: () => undefined,
      },
    });
    const leave = (): void => {
      raises = true;
      expect(() =>
        replica.override(() => {
          d.doc.update((doc) => ({ ...doc, a: 1 }));
          d.refuse(true);
        }),
      ).toThrow('no stamp');
      raises = false;
    };
    leave();
    d.refuse(false);
    run();
    expect(replica.settled()).toBe(true);
    leave();
    run();
    expect(replica.settled()).toBe(false);
    d.refuse(false);
    run(); // the last try may have caused this one
    run();
    expect(replica.settled()).toBe(true);
    expect(d.doc()).toEqual(START);

    for (const call of [
      () => replica.adopt('room'),
      () => replica.settle({}),
    ]) {
      leave();
      d.refuse(false);
      call();
      expect(replica.settled()).toBe(true);
    }
  });

  it('a replica made on a store, or on a node of it, answers for the root', () =>
    inContext(() => {
      const d = document();
      const s = toStore(d.doc);
      const one = sync(s as never, 'me');
      const canEdit = computed(() => isSettled(s.b));
      leaveShown(d, one);
      expect(canEdit()).toBe(false);
      one.replica.destroy();
    }));

  it('with two replicas on one store it is true when both are settled, and one that ended does not count', () =>
    inContext(() => {
      const d = document();
      const s = toStore(d.doc);
      const canEdit = computed(() => isSettled(s));
      const one = sync(d.doc, 'one');
      const two = sync(d.doc, 'two');
      leaveShown(d, one);
      expect(one.replica.settled()).toBe(false);
      expect(canEdit()).toBe(false);
      one.replica.destroy();
      expect(canEdit()).toBe(two.replica.settled());
      two.replica.destroy();
      expect(canEdit()).toBe(true);
    }));

  it('puts no name in the data: a key called settled is data', () =>
    inContext(() => {
      const s = store({ settled: 'mine' });
      expect(s.settled()).toBe('mine');
      expect(isSettled(s)).toBe(true);
      expect(Object.keys(s)).toEqual(['settled']);
      const one = sync(s as never, 'me');
      expect(Object.keys(s)).toEqual(['settled']);
      expect({ ...s() }).toEqual({ settled: 'mine' });
      one.replica.destroy();
    }));
});
