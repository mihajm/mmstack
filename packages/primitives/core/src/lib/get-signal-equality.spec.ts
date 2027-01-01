import { type Signal, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { getSignalEquality } from './get-signal-equality';
import { store } from './store/store';

describe('getSignalEquality', () => {
  it('should return defaultEquals or Object.is behavior by default when no custom equality is provided', () => {
    const sig = signal<number>(0);
    const eq = getSignalEquality(sig);

    expect(typeof eq).toBe('function');
    expect(eq(1, 1)).toBe(true);
    expect(eq(1, 2)).toBe(false);
  });

  it('should return the custom equality function if provided during signal creation', () => {
    const customEqual = (a: number, b: number) => Math.abs(a - b) < 0.1;
    const sig = signal<number>(0, { equal: customEqual });

    const eq = getSignalEquality(sig);

    expect(eq).toBe(customEqual);
    expect(eq(0.1, 0.15)).toBe(true);
    expect(eq(0.1, 0.3)).toBe(false);
  });

  // the function is read from Angular's internals (`signal[SIGNAL].equal`)
  type Doc = { readonly a: number };
  const equal = (a: Doc, b: Doc) => a.a === b.a;
  const HOLDERS: readonly (readonly [string, () => Signal<Doc>])[] = [
    ['signal', () => signal<Doc>({ a: 1 }, { equal })],
    [
      'store',
      () =>
        TestBed.runInInjectionContext(() => store<Doc>({ a: 1 }, { equal })),
    ],
  ];
  for (const [what, make] of HOLDERS)
    it(`should still find the custom \`equal\` of a ${what} where Angular keeps it`, () => {
      expect(
        getSignalEquality(make()),
        `The custom \`equal\` of a ${what} was not found at \`signal[SIGNAL].equal\`. Angular probably moved or renamed it: look at how \`createSignal\` in @angular/core/primitives/signals keeps it now, and change \`getSignalEquality\` to read it from there. Until then every caller falls back to \`Object.is\`.`,
      ).toBe(equal);
    });
});
