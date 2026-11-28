import { createEnvironmentInjector, EnvironmentInjector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { inject } from 'vitest';

import type { RelayFrameTally } from './relay-server';

declare module 'vitest' {
  export interface ProvidedContext {
    relayPort: number;
  }
}

/** The node relay the global setup started for this run. */
export const relayHttp = (): string =>
  `http://127.0.0.1:${inject('relayPort')}`;

export const relaySocket = (writer: string, kind = 'human'): string =>
  `ws://127.0.0.1:${inject('relayPort')}/?writer=${encodeURIComponent(writer)}&kind=${kind}`;

/** Inbound client frame kinds the relay counted for `room`. */
export async function relayStats(room: string): Promise<RelayFrameTally> {
  const all = (await (await fetch(`${relayHttp()}/stats`)).json()) as Record<
    string,
    RelayFrameTally
  >;
  return all[room] ?? { hello: 0, env: 0, presence: 0, signal: 0 };
}

/** A room name no earlier run or test has used: the relay lives for the whole run. */
export const freshRoom = (name: string): string =>
  `${name}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

/** One peer's lifetime: everything created with `injector` goes when `destroy()` runs. */
export function peerScope(): EnvironmentInjector {
  return createEnvironmentInjector([], TestBed.inject(EnvironmentInjector));
}

/** Polls `read` until `ok` holds; rejects with the last value after `timeoutMs`. */
export async function until<T>(
  read: () => T,
  ok: (value: T) => boolean,
  timeoutMs = 10_000,
  label = 'condition',
): Promise<T> {
  const start = Date.now();
  let value = read();
  while (!ok(value)) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(
        `timed out after ${timeoutMs} ms waiting for ${label}; last value: ${JSON.stringify(value)}`,
      );
    }
    await new Promise((r) => setTimeout(r, 25));
    value = read();
  }
  return value;
}

/** Asserts `read` keeps satisfying `ok` for the whole of `ms`. */
export async function holds<T>(
  read: () => T,
  ok: (value: T) => boolean,
  ms: number,
  label = 'condition',
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    const value = read();
    if (!ok(value)) {
      throw new Error(`${label} broke: ${JSON.stringify(value)}`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}
