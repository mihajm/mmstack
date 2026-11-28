import {
  createEnvironmentInjector,
  EnvironmentInjector,
  Injector,
} from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PeerLinks } from './peer-links';
import { presenceChannel, rtcPresence } from './rtc-presence';

const label = presenceChannel.label;

/** Plays the links: frames, opens and closes by hand; records what is broadcast. */
function stubLinks(labels: readonly string[] = [label, 'other']) {
  const messageCbs = new Set<(o: string, f: string, c: string) => void>();
  const openCbs = new Set<(o: string, c: string) => void>();
  const closeCbs = new Set<(o: string) => void>();
  const endCbs = new Set<() => void>();
  const sent: string[] = [];
  const add =
    <T>(set: Set<T>) =>
    (cb: T) => (set.add(cb), () => void set.delete(cb));
  const links = {
    channels: labels,
    onMessage: add(messageCbs),
    onOpen: add(openCbs),
    onClose: add(closeCbs),
    onEnd: add(endCbs),
    broadcast: (frame: string, channel: string) => {
      if (channel === label) sent.push(frame);
    },
  } as unknown as PeerLinks;
  return {
    links,
    sent,
    deliver: (origin: string, frame: string, channel = label) => {
      for (const cb of [...messageCbs]) cb(origin, frame, channel);
    },
    open: (origin: string) => {
      for (const cb of [...openCbs]) cb(origin, label);
    },
    close: (origin: string) => {
      for (const cb of [...closeCbs]) cb(origin);
    },
    listeners: () =>
      messageCbs.size + openCbs.size + closeCbs.size + endCbs.size,
  };
}

const roster =
  (members: readonly string[]) => (cb: (m: readonly string[]) => void) => (
    cb(members),
    () => undefined
  );

const frame = (seq: number, value: unknown) => JSON.stringify({ seq, value });

describe('rtcPresence contract', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const make = (
    stub: ReturnType<typeof stubLinks>,
    extra: { throttleMs?: number; injector?: Injector } = {},
  ) =>
    rtcPresence<unknown>(stub.links, {
      roster: roster(['a']),
      injector: extra.injector ?? TestBed.inject(Injector),
      ...(extra.throttleMs === undefined
        ? {}
        : { throttleMs: extra.throttleMs }),
    });

  it('a well-formed frame on another channel is not presence', () => {
    const stub = stubLinks();
    const p = make(stub);
    stub.deliver('a', frame(1, 'x'), 'other');
    expect(p.peers().size).toBe(0);
    stub.deliver('a', frame(1, 'x'));
    expect(p.peers().get('a')).toBe('x');
  });

  it('a link that closes forgets its origin while the roster still lists it', () => {
    const stub = stubLinks();
    const p = make(stub);
    stub.open('a');
    stub.deliver('a', frame(1, 'x'));
    expect(p.peers().get('a')).toBe('x');
    stub.close('a');
    expect(p.peers().has('a')).toBe(false);
  });

  it('honors a configured throttleMs', () => {
    const stub = stubLinks();
    const p = make(stub, { throttleMs: 200 });
    stub.open('r');
    p.set(1);
    TestBed.tick();
    vi.advanceTimersByTime(50);
    p.set(2);
    TestBed.tick();
    vi.advanceTimersByTime(100);
    TestBed.tick();
    expect(stub.sent.map((f) => JSON.parse(f).value)).toEqual([1]);
    vi.advanceTimersByTime(100);
    TestBed.tick();
    expect(stub.sent.map((f) => JSON.parse(f).value)).toEqual([1, 2]);
  });

  it('destroying its injector stops it and releases the links', () => {
    const stub = stubLinks();
    const scope = createEnvironmentInjector(
      [],
      TestBed.inject(EnvironmentInjector),
    );
    const p = make(stub, { injector: scope });
    expect(stub.listeners()).toBeGreaterThan(0);
    scope.destroy();
    expect(stub.listeners()).toBe(0);
    stub.deliver('a', frame(1, 'late'));
    expect(p.peers().size).toBe(0);
  });
});
