import { computed, signal, untracked } from '@angular/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { memberId, type CensusError, type CensusMember } from './census';
import { createCensus } from './census-registry';
import { type DeadlineArm } from './settlement-deadline';

function member(name: string, pending = signal(true)) {
  const m: CensusMember = {
    id: memberId(name, 0),
    displayName: name,
    readiness: true,
    paused: signal(false).asReadonly(),
    pending,
    inFlight: pending,
    failure: signal<CensusError | undefined>(undefined).asReadonly(),
    retry: undefined,
  };
  return { m, pending };
}

function controlledArm() {
  const armed: { fire: () => void; ms: number; cancelled: boolean }[] = [];
  const arm: DeadlineArm = (fire, ms) => {
    const entry = { fire, ms, cancelled: false };
    armed.push(entry);
    return () => {
      entry.cancelled = true;
    };
  };
  return { arm, armed };
}

describe('settlement deadline in a census', () => {
  afterEach(() => vi.useRealTimers());

  it('a member still pending when its time runs out is declared failed', async () => {
    const { arm, armed } = controlledArm();
    const census = createCensus({ deadline: { ms: 100, arm } });
    census.register(member('orders').m);
    await Promise.resolve();
    expect(armed.map((a) => a.ms)).toEqual([100]);
    expect(census.foldState().kind).toBe('pending');

    armed[0].fire();
    expect(census.foldState().kind).toBe('error');
    expect(census.failures().map((f) => f.displayName)).toEqual(['orders']);
  });

  it('a member that settled before its time ran out is not failed when it goes pending later', async () => {
    const { arm, armed } = controlledArm();
    const census = createCensus({ deadline: { ms: 100, arm } });
    const { m, pending } = member('orders');
    census.register(m);
    await Promise.resolve();

    pending.set(false);
    armed[0].fire();
    expect(census.foldState().kind).toBe('idle');

    pending.set(true);
    expect(census.foldState().kind).toBe('pending');
    expect(census.failures()).toEqual([]);
  });

  it('a breach goes away when the member settles', async () => {
    const { arm, armed } = controlledArm();
    const census = createCensus({ deadline: { ms: 100, arm } });
    const { m, pending } = member('orders');
    census.register(m);
    await Promise.resolve();
    armed[0].fire();
    expect(census.foldState().kind).toBe('error');

    pending.set(false);
    expect(census.foldState().kind).toBe('idle');
    expect(census.failures()).toEqual([]);
  });

  it('each pending stretch gets its own time: settling clears a breach, going pending again restarts the clock', async () => {
    const { arm, armed } = controlledArm();
    const census = createCensus({ deadline: { ms: 100, arm } });
    const { m, pending } = member('orders');
    census.register(m);
    await Promise.resolve();
    armed[0].fire();
    expect(census.foldState().kind).toBe('error');

    pending.set(false);
    expect(census.foldState().kind).toBe('idle');
    expect(armed[0].cancelled).toBe(true);

    pending.set(true);
    expect(census.foldState().kind).toBe('pending');
    expect(census.failures()).toEqual([]);
    expect(armed.length).toBe(2);
    expect(armed[1].cancelled).toBe(false);

    armed[1].fire();
    expect(census.failures().map((f) => f.displayName)).toEqual(['orders']);
  });

  it('a stale clock from an earlier stretch does not breach a later one', async () => {
    const { arm, armed } = controlledArm();
    const census = createCensus({ deadline: { ms: 100, arm } });
    const { m, pending } = member('orders');
    census.register(m);
    await Promise.resolve();
    pending.set(false);
    expect(census.foldState().kind).toBe('idle');
    pending.set(true);
    expect(census.foldState().kind).toBe('pending');
    armed[0].fire();
    expect(census.foldState().kind).toBe('pending');
    armed[1].fire();
    expect(census.foldState().kind).toBe('error');
  });

  it('leaving cancels the clock of that member', async () => {
    const { arm, armed } = controlledArm();
    const census = createCensus({ deadline: { ms: 100, arm } });
    const leave = census.register(member('a').m);
    census.register(member('b').m);
    await Promise.resolve();
    leave();
    expect(armed.map((a) => a.cancelled)).toEqual([true, false]);
  });

  it('the default clock is a real timer: it fires after ms and leaving clears it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const census = createCensus({ deadline: { ms: 50 } });
    census.register(member('hung').m);
    const leave = census.register(member('gone').m);
    await Promise.resolve();
    expect(vi.getTimerCount()).toBe(2);

    expect(() => leave()).not.toThrow();
    expect(vi.getTimerCount()).toBe(1);

    vi.advanceTimersByTime(49);
    expect(census.foldState().kind).toBe('pending');
    vi.advanceTimersByTime(1);
    expect(census.failures().map((f) => f.displayName)).toEqual(['hung']);
  });

  it('registering does not read the member; a pending member nobody reads still gets its clock', async () => {
    const { arm, armed } = controlledArm();
    const census = createCensus({ deadline: { ms: 100, arm } });
    let reads = 0;
    const { m } = member('orders');
    census.register({
      ...m,
      pending: computed(() => {
        reads++;
        return true;
      }),
    });
    expect(reads).toBe(0);
    expect(armed).toEqual([]);

    await Promise.resolve();
    expect(reads).toBe(1);
    expect(armed.map((a) => a.ms)).toEqual([100]);
  });

  it('a member can register from inside the computation its own state reads', async () => {
    const { arm } = controlledArm();
    const census = createCensus({ deadline: { ms: 100, arm } });
    const source = signal(true);
    let built: CensusMember | undefined;
    const scope = computed((): { readonly value: boolean } => {
      const value = source();
      if (!built) {
        built = {
          ...member('orders').m,
          pending: computed(() => scope().value),
        };
        const registering = built;
        untracked(() => census.register(registering));
      }
      return { value };
    });

    expect(() => scope()).not.toThrow();
    await Promise.resolve();
    expect(census.foldState().kind).toBe('pending');
    source.set(false);
    expect(census.foldState().kind).toBe('idle');
  });

  it('a member that leaves before its first read is never read and arms nothing', async () => {
    const { arm, armed } = controlledArm();
    const census = createCensus({ deadline: { ms: 100, arm } });
    let reads = 0;
    const leave = census.register({
      ...member('orders').m,
      pending: computed(() => {
        reads++;
        return true;
      }),
    });
    leave();
    await Promise.resolve();
    expect(reads).toBe(0);
    expect(armed).toEqual([]);
  });

  it('a member whose pending state throws does not throw from registration or from the deferred read', async () => {
    const { arm, armed } = controlledArm();
    const census = createCensus({ deadline: { ms: 100, arm } });
    const broken = computed((): boolean => {
      throw new Error('broken member');
    });

    expect(() =>
      census.register({ ...member('orders').m, pending: broken }),
    ).not.toThrow();
    await Promise.resolve();
    expect(armed).toEqual([]);
    expect(() => census.foldState()).toThrow('broken member');
  });

  it('a census without a deadline arms nothing', () => {
    vi.useFakeTimers();
    const census = createCensus();
    census.register(member('m').m);
    expect(vi.getTimerCount()).toBe(0);
  });
});
