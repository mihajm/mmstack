/**
 * The rule that drops what a room keeps of an origin gone silent, and the client's side of it, over
 * every history of a small room. The larger sizes are `origins-collector.model.nightly.spec.ts`.
 */
import { describe, expect, it } from 'vitest';
import {
  DESIGN,
  explore,
  kindOf,
  SOUND,
  WRONG,
  type Config,
} from './origins-collector.model.support';

const SIZE = { paths: 1, versions: 2, cuts: 3 };
const run = (change: Partial<Config>, until?: readonly string[]) =>
  explore({ ...DESIGN, ...SIZE, ...change }, until);

describe('an origin that is dropped: every history of one path, two writes and three cuts', () => {
  it.each(SOUND)('$name: no fault', ({ change }) => {
    const r = run(change);
    expect(r.capped).toBe(false);
    expect(Object.fromEntries(r.faults)).toEqual({});
    expect(r.stuck).toBe(0);
  });

  it.each(WRONG)('$name: shown as $expect', ({ change, expect: kinds }) => {
    const seen = new Set([...run(change, kinds).faults.keys()].map(kindOf));
    expect([...seen]).toEqual(expect.arrayContaining([...kinds]));
  });

  it.each([1, 2])(
    'with N=%i the histories drop origins, expire writes and keep others',
    (N) => {
      const { notes, entriesAfterLongAbsence } = run({ N });
      for (const note of [
        'dropped',
        'expired, and the room has it',
        'expired, never taken',
        'kept, though away for long',
      ])
        expect(notes.get(note) ?? 0, note).toBeGreaterThan(0);
      expect(entriesAfterLongAbsence).toBe(0);
    },
  );
});
