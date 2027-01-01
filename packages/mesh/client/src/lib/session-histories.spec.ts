/**
 * Random histories of a session whose application code and transport raise, over a real relay. The
 * long run is `session-histories.nightly.spec.ts`.
 */
import {
  ACTS,
  EVERY_RAISER,
  histories,
  history,
} from './testing/session-histories';
import { originsHistories } from './testing/origins-histories';

describe('meshSession: random histories', () => {
  it('end with one document, every write recorded and answered, every waiter told', async () => {
    const { wrong, did, raised } = await histories(1, 150);
    expect(wrong).toEqual([]);
    // the histories reach what they are made of
    expect(ACTS.filter((x) => !did.has(x))).toEqual([]);
    expect(EVERY_RAISER.filter((x) => !raised.has(x))).toEqual([]);
  }, 60_000);

  it('a seed plays the same history again', async () => {
    expect(await history(7)).toEqual(await history(7));
  });
});

describe('meshSession: random histories of a room that forgets silent origins', () => {
  it.each([1, 2])(
    'with a limit of %i no write lands twice and nobody is told a false thing',
    async (afterCuts) => {
      const { wrong, counts } = await originsHistories(1, 60, { afterCuts });
      expect(wrong).toEqual([]);
      // the histories reach what they are made of
      for (const what of ['dropped', 'expired', 'expired, and the room had it'])
        expect(counts[what] ?? 0, what).toBeGreaterThan(0);
    },
    60_000,
  );
});
