import { computed, isSignal, signal } from '@angular/core';
import { SIGNAL } from '@angular/core/primitives/signals';
import { describe, expect, it } from 'vitest';
import { getSignalEquality } from '../get-signal-equality';
import { isMutable, mutable } from '../mutable';
import { transactional } from './active-transaction';
import { createTransactionJournal } from './transaction-journal';
import { writeFace, type FaceWrite } from './write-face';

const nodeOf = (sig: unknown) => (sig as Record<symbol, unknown>)[SIGNAL];

describe('writeFace', () => {
  it('shares the reactive node of its source: one signal to the graph, the source’s equality', () => {
    const equal = (a: { id: number }, b: { id: number }) => a.id === b.id;
    const source = signal({ id: 1 }, { equal });
    const face = writeFace(source, {});
    expect(face).not.toBe(source);
    expect(isSignal(face)).toBe(true);
    expect(nodeOf(face)).toBe(nodeOf(source));
    expect(getSignalEquality(face)).toBe(equal);
  });

  it('a reader of the face recomputes once per write, whichever form was written', () => {
    const source = signal(0);
    const face = writeFace(source, {});
    let runs = 0;
    const reader = computed(() => (runs++, face()));
    expect([reader(), runs]).toEqual([0, 1]);
    face.set(1);
    expect([reader(), runs]).toEqual([1, 2]);
    source.set(2);
    expect([reader(), runs]).toEqual([2, 3]);
    face.set(2);
    expect([reader(), runs]).toEqual([2, 3]);
  });

  it('runs before, the write, then after; a write on the source runs neither', () => {
    const source = signal(0);
    const log: string[] = [];
    const face = writeFace(source, {
      before: (write) => log.push(`before ${write} at ${source()}`),
      after: (write) => log.push(`after ${write} at ${source()}`),
    });
    face.set(1);
    face.update((n) => n + 1);
    source.set(9);
    expect(log).toEqual([
      'before set at 0',
      'after set at 1',
      'before update at 1',
      'after update at 2',
    ]);
  });

  it('a before hook that throws refuses the write: nothing lands, after does not run', () => {
    const source = signal(0);
    const after: FaceWrite[] = [];
    const face = writeFace(source, {
      before: () => {
        throw new Error('refused');
      },
      after: (write) => after.push(write),
    });
    expect(() => face.set(1)).toThrow('refused');
    expect([source(), after]).toEqual([0, []]);
  });

  it('carries mutate and inline for a mutable source, and only then', () => {
    const log: FaceWrite[] = [];
    const hooks = { before: (write: FaceWrite) => log.push(write) };
    const plain = writeFace(signal(0), hooks);
    expect(isMutable(plain)).toBe(false);
    const source = mutable<number[]>([]);
    const face = writeFace(source, hooks);
    expect(isMutable(face)).toBe(true);
    let runs = 0;
    const reader = computed(() => (runs++, face().length));
    expect([reader(), runs]).toEqual([0, 1]);
    face.mutate((list) => (list.push(1), list));
    face.inline((list) => void list.push(2));
    expect([reader(), runs, log]).toEqual([2, 2, ['mutate', 'inline']]);
    expect(face.asReadonly()()).toBe(source());
  });

  it('transactional() and a journal’s track() are both faces over the source’s node', () => {
    const source = signal(0);
    const recorded = transactional(source);
    const tracked = createTransactionJournal().track(source);
    expect(nodeOf(recorded)).toBe(nodeOf(source));
    expect(nodeOf(tracked)).toBe(nodeOf(source));
    expect(getSignalEquality(recorded)).toBe(getSignalEquality(source));
  });
});
