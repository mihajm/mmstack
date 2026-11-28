import { runBootRace } from './boot-race';

/**
 * These tests CHARACTERIZE a known gap — they assert the current (wrong) boot behavior so it is
 * pinned and visible. When worker+mesh+persist compose on one store, boot has two hydration
 * sources (disk + relay welcome) with no provenance, so `persist`'s boot-window guard resolves it
 * by attach-order/timing, never a merge. Since the boot loads its journal first, a disk read that
 * resolves during the boot is a held edit concurrent with the room (it cites nothing), so the fold
 * ranks it by stamp. The right answer (rebase the disk's offline edits onto the
 * room state) is branching-state's job; when B lands, these expectations flip to "converged".
 */
describe('scenario: boot race (disk vs relay) — KNOWN GAP, feeds branching-state', () => {
  it('persist-first: the relay welcome wins and the offline disk edits are LOST', async () => {
    const res = await runBootRace({ attachOrder: 'persist-first' });
    expect(res.bootRoot.labels.x).toBe('from-room'); // relay state adopted
    expect(res.bootRoot.labels.x).not.toBe('offline-edit'); // <- data loss: the offline edit is gone
    expect(res.bootRoot.counters.a).toBe(7); // relay's value, not disk's 42
  });

  it('mesh-first: the stale disk lands inside the boot hold as a write that cites nothing, and the room value outranks it — the offline edits are LOST here too', async () => {
    const res = await runBootRace({ attachOrder: 'mesh-first' });
    // The boot loads its journal before it says hello, so persist's disk read resolves while the
    // boot is held: the disk adoption is a held edit, sent after the welcome, citing nothing, so
    // it is concurrent with the room's write and the fold ranks them by stamp. The room's write is
    // stamped later here, so it wins on both peers. The gap is unchanged: persist has no
    // provenance, and nothing merges the offline edit onto the room state.
    expect(res.bootRoot.labels.x).toBe('from-room');
    expect(res.bootRoot.counters.a).toBe(7); // the room's value, not disk's 42
    expect(res.roomRoot).toEqual(res.bootRoot); // and the room converged with the boot peer
  });

  it('the two orderings agree on the room value, and neither is a merge (the boot outcome is still unarbitrated)', async () => {
    const a = await runBootRace({ attachOrder: 'persist-first' });
    const b = await runBootRace({ attachOrder: 'mesh-first' });
    expect(a.bootRoot.labels.x).toBe(b.bootRoot.labels.x); // the async boot holds both disk reads
    // and neither is the merge a human would want (offline-edit on x AND from-room's counters):
    const merged = (r: typeof a) =>
      r.bootRoot.labels.x === 'offline-edit' && r.bootRoot.counters.a === 7;
    expect(merged(a)).toBe(false);
    expect(merged(b)).toBe(false);
  });
});
