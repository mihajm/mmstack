import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createJournal, memoryJournalPort } from './journal';
import { opLog } from './op-log';
import { opSync } from './op-sync';

const real = globalThis.crypto;

const makers: readonly [string, () => string][] = [
  [
    "a journal's instance()",
    () =>
      createJournal(memoryJournalPort(), {
        fold: (s: number, r: number) => s + r,
        initial: 0,
        isRecord: (v): v is number => typeof v === 'number',
        isState: (v): v is number => typeof v === 'number',
      }).instance(),
  ],
  [
    "an engine's origin made with none given",
    () =>
      TestBed.runInInjectionContext(() => {
        const sync = opSync(signal({ v: 1 }), { writer: 'w' });
        const origin = sync.origin;
        sync.destroy();
        return origin;
      }),
  ],
  [
    "an op log's origin made with none given",
    () =>
      TestBed.runInInjectionContext(() => {
        const s = signal({ v: 1 });
        const log = opLog(s);
        s.set({ v: 2 });
        log.flush();
        const origin = log.latest()?.origin ?? '';
        log.destroy();
        return origin;
      }),
  ],
];

describe('generated ids without crypto.randomUUID', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    expect(globalThis.crypto).toBe(real);
  });

  for (const [name, make] of makers) {
    it(`${name} is 32 hex characters from getRandomValues when randomUUID is missing, and two differ`, () => {
      vi.stubGlobal('crypto', {
        getRandomValues: real.getRandomValues.bind(real),
      });
      const a = make();
      const b = make();
      expect(a).toMatch(/^[0-9a-f]{32}$/);
      expect(b).toMatch(/^[0-9a-f]{32}$/);
      expect(a).not.toBe(b);
    });

    it(`${name} is not empty when crypto has neither randomUUID nor getRandomValues`, () => {
      vi.stubGlobal('crypto', undefined);
      const a = make();
      expect(typeof a).toBe('string');
      expect(a).not.toBe('');
    });
  }
});
