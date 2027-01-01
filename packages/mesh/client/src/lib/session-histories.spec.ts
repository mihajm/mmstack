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
