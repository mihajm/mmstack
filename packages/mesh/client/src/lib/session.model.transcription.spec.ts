/**
 * TRANSCRIPTION: the client model's schedules, played against the real client. Each schedule runs twice under the
 * model's world (`testing/session-journal-model.ts`): once with the model's `Client`, once with the real client
 * (`testing/session-transcription-world.ts`: `meshSession` over a journal from `createJournal` over a store that is
 * the world's storage, the real `opSync` with `emissionFloor` from the journal's state, the boot through
 * `openSessionJournal`, `judgeIncompatible`, `restoreEngine`, `bootHold` and `mintHeld`). The two worlds step in
 * lockstep and are compared after every step on what an observer outside the client sees: every frame each
 * connection carried both ways, every frame the relay received with its outcome, the `unstored` list as shown and its
 * listings, the conflict notices, every stored batch (boot, landing step, submission steps, records), and `acked()`,
 * `hasUnacked()` and readiness; the waiters' outcomes at the end. A run stops at its first difference.
 *
 * SEAMS (what each translation loses):
 *  - writes: a model write (path, bump) is one `set` of a fresh token at that key of the store, plain or under
 *    `override`; its content tag is named from its first envelope (`<key>#<boot>`), a re-author keeps the token and so
 *    the tag. Keys are `<origin>@<version>`; the real origin (minted at random) is named `c<boot>` at its `born`.
 *    Values, merges and the store's materialization are not compared.
 *  - cites, AS WRITTEN: both sides cite every live sibling they observed at a write's path, and a seed is the root's
 *    register, cited at none. Cites are compared as written, as sets (sorted on both sides: the relay
 *    and the engine read them with `includes`), on the wire both ways, in the received list and in the stored records.
 *    Kept of the earlier seam: what the cites mean at the relay (`meaningOf`: covered by the generation's
 *    evidence or not, and the register entries an admission supersedes) is still compared per received frame, FIRST,
 *    so a run whose only difference is the cites as written is reported apart ("CITES AS WRITTEN ONLY"), still a
 *    difference. Set `MESH_TRANSCRIPTION_MEANING` to compare by meaning only (the old seam, for reading what lies
 *    behind a cites difference; never for a verdict). Lost: only the order of a cite list.
 *  - held edits: the real boot mints one write per held segment (consecutive plain edits are one net
 *    change, an override is its own); the model one per held edit. Within one hold, a plain edit that follows a plain
 *    edit with no override between them is dropped from BOTH runs (`dropsHeld`), so each hold holds one write per
 *    segment on both sides; the count is reported. Lost: a segment of two plain edits (two paths in one envelope, or a
 *    value overwritten in the hold) is never minted.
 *  - a welcome: the model's register view becomes real register checkpoints (a seed's sibling is the root register,
 *    every other sibling its key's register, the baseline as the register's epoch); its generation's evidence becomes
 *    what a real relay sends, each version read as the stamp of the envelope that carries it: this generation's ranges
 *    (and `wm`, their maxima), the settled stamp of each origin's highest version, the first stamp of its lowest, the
 *    cut's `preCutMax` and its extent per path (a seed's at the root); receipts become flat ranges per origin over the
 *    lineage. The model reads stamps as versions, so the adapter checks that each origin's stamps rise with its
 *    versions (a break throws). A delta's or
 *    an up-to-date welcome's receipts have no place on the real wire: an own write such a welcome names is acked by
 *    its envelope in the delta, without the `receipt` flag (which counts only at an install of another generation).
 *  - peers: a peer's write is a real envelope built from the relay's admission row (origin `z`, its own stamps, the
 *    row's cites; the model's peer cites the relay's siblings at the path, a seed's among them, a dot neither client holds at
 *    that path; no difference has been traced to it).
 *  - records: each real record is translated to the model's (a real `seed` is the model's `write` marked seed and its
 *    `seed`); an own evidence entry at epoch 0 is not recorded by the real fold (`ownEpochs`) and is left out on both
 *    sides; a seed record's `conflicts` are compared as a set (every reader of it, on both sides, reads membership);
 *    group boundaries inside one batch are not compared (a batch lands whole), submission steps are.
 *  - a lost seed's window: a stored `write` record that both sides' folds parked behind a lost seed
 *    at that record (a seed judged lost, its deciding snapshot still owed) is compared without its epoch and cites;
 *    its version, path, content, binding, bump and schema still are. Each side decides it from its own fold, folded
 *    record by record over each submitted group (the model's `applyRecord`, the real `foldJournal`: a lost seed held
 *    when the `write` record is reached); only a write both sides parked so is under the seam. Not a write parked
 *    behind a PENDING seed, nor any write that is sent: a write of the window that reaches either relay ends the run as
 *    a difference. After a reboot in that window the real engine is given the carried writes back and a new
 *    write takes its epoch and cites from them, where the model's does not; such a write is parked, never sent as
 *    itself, and discarded or carried by the next seed, so nothing reads its epoch or cites. Lost: a wrong epoch or
 *    cite on a write of that window would not be seen. The count is reported.
 *  - storage: the real journal is the one `openSessionJournal` (through `sessionBoot`) creates over a `JournalStore`
 *    the world holds, one per boot (`Disk.tab`). Its reads and the boot's delete are answered at once. A claim of the
 *    log's tail (rewritten whole at each claim; its last batch is the new one) waits for the world: `land` stores it
 *    with the store's rank check (a refusal would answer `false` and end the journal `'moved'`; with one writer at a
 *    time none has been seen), `fail` answers it with an error (an outcome not known; with `landed` it is stored at the
 *    next crash, as the model's batch in limbo), `crash` stores it when the act says the batch in flight lands, and a
 *    crashed boot is answered nothing more. The stored batches compared are the last batch of each stored claim, at
 *    the step it was stored; the trimmed tail and the snapshot are not compared (a load of either side reads the
 *    fold). A clear batch's claim is stored at once: the model wipes at its clear, or at the landing of the batch in
 *    flight, and the real journal claims its clear batch right after that answer. The real journal compacts by its own
 *    count (`compactAfter`, the default 32, as the boot creates it), its snapshot claims stored at once; the model's
 *    compaction act is played on the model alone, and a failing one is dropped from both runs (the count is
 *    reported). Lost: a compaction that fails (the real one's counterpart, an unknown answer to its own snapshot
 *    claim, ending it through `onEnd` with nothing in flight, is never played), a snapshot claim held while records
 *    wait, and when the real journal compacts. A clear made after the model's journal failed is dropped from both
 *    runs (the count is reported): the model's clear wipes storage then, which is the shell's clear after an ending
 *    (a fresh journal over the store appends the clear batch when its tip has not moved), and the
 *    real session alone has no such path (its stopped journal refuses the clear). Lost: the clear after a storage
 *    ending (the shells' specs cover it). An unreadable read cuts the run (the boot's memory journal lands at once,
 *    out of the world's hands).
 *  - steps: each world step is applied, then the real promises drain, then the turn ends. The real client continues
 *    a landing at once (sends, settles, announces); the model does so at its next `release`. So frames the real client
 *    hands over during a `land` step reach the wire at the next `release` (in order; a frame held past a welcome, or
 *    held when a clear is made, cuts the run: the real one went out before the clear, the model's is forestalled by
 *    it); a frame of any other step is handed over at its step and passes the held ones, as the model places it
 *    (lost: the real wire order between a landing's frame and a later frame before the next release). Conflict notices
 *    are sampled from the real list at each `release`, except from a clear's call until the session ends: a clearing
 *    session tells the application nothing on both sides (the real one calls no hook then), while its list reads empty
 *    at once (lost: a real notice made while clearing would not be seen; the real one has no path to make one). Waiters
 *    are compared at the end; a crashed boot's waiters
 *    keep the state they had at the crash (what a dead tab's session does afterwards is never seen). The real
 *    session settles its waiters after every change (a landing, a deliver, a read, a storage failure, a clear); the
 *    model's settle only in its `release` and at an outdated ending, so the model client's waiters are settled after
 *    every step too (`settleWaiters`, which changes nothing else). Lost: a model waiter that settles late.
 *  - the boot: the session is built at the step the model's client starts running (the read, or the release after the
 *    `born` record lands); the acknowledgement API is masked until then (before the session it belongs to the shell).
 *  - the connection: the real client learns of a connection gone at the end of the step (its close is fired); a
 *    reconnect is its reconnect timer, fired at the world's `connect`; the hello timer never fires. Readiness is the
 *    real `compact` frame's flag. The press: a new generation releases it on both sides and the
 *    adapter never declares one of its own; a lost connection releases the real press (session.ts `lost()`) and not
 *    the model's, so the suite releases the model's press when its connection goes down within a boot. A press act
 *    made before a boot's first install is dropped from both runs (the two sides follow different rules, pinned below; the count is reported).
 *    Lost: a press made in that window. `compact` frames are not forwarded to the relay.
 *  - a close: the model's `close` acts only while its session clears, and the real session's `close()` is called only
 *    while its journal clears and the session has not ended; no generator draws the act. The real journal's claim
 *    handed over at a close (what is queued, or a clear not yet issued, with nothing of it out) needs a close with no
 *    append out, which a step of this world cannot make while clearing: it is counted (never seen so far) and not
 *    compared. Lost: every close outside a clear, and the handover itself.
 *  - the application: the model's status notice (readiness and every install) has no real counterpart and is not
 *    compared; its hook writes are not mapped, so both clients run under a quiet application.
 *
 * NON-COVERAGE: hook writes (S15); an unreadable journal and the memory journal (S21); a compaction that fails, a
 * clear after a storage ending, and a claim refused by a second writer (the world has one tab); a frame held at a
 * clear; a close outside a clear, and the claim a close hands over; a held segment of two plain
 * edits; `clear()` before the session exists; a frame the real client hands over at a landing past a welcome;
 * everything after the first difference of a run; a press made before a boot's first install; the hello timeout and
 * request-id rejects (the model has none); the defensive and broken environments, the flagged configurations and the
 * mutants of the model; values and merges.
 *
 * The generators are re-declared below from `session-journal.model.spec.ts`, unchanged; the sweep's plans re-declare
 * its `run` and `probes`. The first three sweeps are its schedules with acts taken out (stated at each).
 */
import { describe, expect, it, vi } from 'vitest';
import {
  type Act,
  pendingKeys,
  writeKey,
} from './testing/session-journal-model';
import { RealClient } from './testing/session-transcription-world';
import {
  BREAK,
  DEBUG,
  LOST_WINDOW_SEAM,
  OFF,
  OPEN_DIFFERENCES,
  type Outcome,
  type Plan,
  SKIP_EARLY_PRESS,
  apiOf,
  both,
  connectAndInstall,
  drain,
  enumeratedPlans,
  filteredPlans,
  findPlan,
  firstDiff,
  newPair,
  planned,
  play,
  playOn,
  put,
  report,
  settleBoth,
  settledText,
  sweep,
  sweepOnly,
  sweepPlans,
  take,
  tally,
} from './session.model.transcription.support';

vi.setConfig({ testTimeout: 120_000 });

describe('TRANSCRIPTION: the client model against the real client', () => {
  it.skipIf(OFF)(
    'the comparison sees a difference: the real client given one more write than the model differs',
    async () => {
      const acts: Act[] = [
        { t: 'load' },
        { t: 'read' },
        { t: 'land' },
        { t: 'release' },
        ...connectAndInstall(),
        ...drain(),
      ];
      const p = newPair();
      for (const a of acts) expect(await both(p, a)).toBeNull();
      await p.r.advance({ t: 'write', path: 'p', bump: false, schemaOk: true });
      p.m.exec({ t: 'wait' });
      p.mApi.push(apiOf(p.m, true));
      p.rApi.push(apiOf(p.r, true));
      expect(firstDiff(p)?.key).toBe('api');
      const out = await settleBoth(p);
      expect(out?.kind).toBe('differ');
    },
  );

  // a short daily sample; the full sweeps are in session.model.transcription.nightly.spec.ts
  it.skipIf(OFF)(
    'the write side, a short daily sample: the first 20 schedules show no difference',
    async () => {
      const t = tally();
      await sweepOnly(
        filteredPlans(
          20,
          false,
          ['cut', 'evict', 'lineage'],
          7919,
          'write side',
        ),
        t,
      );
      expect(t.differ.size, report(t)).toBe(0);
    },
    300000,
  );

  it.skipIf(OFF)(
    'one schedule by hand, compared whole: a first boot, an install, writes at both paths, a bump, a waiter, a reconnect with a delta',
    async () => {
      const acts: Act[] = [
        { t: 'load' },
        { t: 'read' },
        { t: 'land' },
        { t: 'release' },
        ...connectAndInstall(),
        ...drain(),
        ...put('p'),
        { t: 'wait' },
        ...put('q', true),
        ...drain(),
        { t: 'peer', path: 'p', bump: false },
        ...drain(),
        ...put('p'),
        { t: 'drop' },
        ...connectAndInstall(),
        ...drain(),
      ];
      const out = await play(acts);
      expect(out).toEqual({ kind: 'whole', steps: expect.any(Number) });
    },
  );

  // differences once found compare whole on the corrected side (the model for the first three, the real client for the
  // last): kept as regressions
  it.skipIf(OFF).each([
    [
      'a peer sibling the real write supersedes and the model write does not',
      'write side seed 7919',
      () =>
        findPlan(
          filteredPlans(
            1,
            false,
            ['cut', 'evict', 'lineage'],
            7919,
            'write side',
          ),
          'seed 7919',
        ),
    ],
    [
      'a seed cited as the top of a path, uncovered at a new generation',
      'seed 1710504',
      () => planned(1710504),
    ],
    [
      'the epoch under a pending seed of a room that is not empty',
      'seed 61943457 opening 5',
      () => findPlan(sweepPlans(), 'seed 61943457 opening 5'),
    ],
    [
      'a boot that holds a conflict from an earlier boot and ends outdated before its first release makes no notice',
      'seed 123886930 opening 26',
      () => findPlan(sweepPlans(), 'seed 123886930 opening 26'),
    ],
  ] as [string, string, () => Plan][])(
    'a regression, %s (%s): compared whole, cites as written',
    async (_, __, plan) => {
      const out = await play(plan().acts);
      expect(out.kind === 'whole' ? 'whole' : JSON.stringify(out)).toBe(
        'whole',
      );
    },
  );

  // the open differences, each pinned on the first run that showed it; red until one side changes
  it.skipIf(OFF).each([
    [
      'on the model side, a refused own write still in the store, not the newest there, leaves its cites out of the view',
      'write side seed 39595',
      () =>
        findPlan(
          filteredPlans(
            5,
            false,
            ['cut', 'evict', 'lineage'],
            7919,
            'write side',
          ),
          'seed 39595',
        ),
    ],
    [
      'on the real side, a batch of several groups lands, a waiter resolves at the first group before the refusal its last group holds is counted as stored',
      'generations seed 3979867819',
      () =>
        findPlan(
          filteredPlans(
            300,
            true,
            ['evict', 'lineage'],
            15485867,
            'generations',
          ),
          'seed 3979867819',
        ),
    ],
  ] as [string, string, () => Plan][])(
    'a difference, %s (%s): compared whole',
    async (_, __, plan) => {
      const out = await play(plan().acts);
      expect(out.kind === 'whole' ? 'whole' : JSON.stringify(out)).toBe(
        'whole',
      );
    },
  );

  // open: neither side was changed by the write-time collection, and its replay bar reaches both. Each names the
  // comparison that differs; a row that compares whole fails here and in the faithful sweep, and is then removed
  it.skipIf(OFF).each(OPEN_DIFFERENCES)(
    'an open difference, %s (%s): differs at %s',
    async (_, label, key) => {
      const out = await play(findPlan(sweepPlans(), label).acts);
      expect(out.kind === 'differ' ? out.key : out.kind).toBe(key);
    },
  );

  it.skipIf(OFF)(
    "the two sides follow different rules: a press made after a reboot's start and before its first install, the welcome being the generation the journal holds: the model releases it, the real keeps it",
    async () => {
      SKIP_EARLY_PRESS.on = false;
      try {
        const out = await play(
          findPlan(sweepPlans(), 'seed 15485872 opening 9').acts,
        );
        expect(out.kind === 'whole' ? 'whole' : JSON.stringify(out)).toBe(
          'whole',
        );
      } finally {
        SKIP_EARLY_PRESS.on = true;
      }
    },
  );

  it.skipIf(OFF)(
    'a new generation releases the press on both sides, with no press declared again by the adapter',
    async () => {
      const out = await play([
        { t: 'load' },
        { t: 'read' },
        { t: 'land' },
        { t: 'release' },
        ...connectAndInstall(),
        ...drain(),
      ]);
      expect(out.kind === 'whole' ? 'whole' : JSON.stringify(out)).toBe(
        'whole',
      );
    },
  );

  it.skipIf(OFF)(
    "an earlier difference was this adapter: with a frame of another step held behind a landing's, the hello at the refusal is missing at step 87; handed over at its step, the run passes that step",
    async () => {
      const plan = findPlan(sweepPlans(), 'seed 123886931 opening 27');
      RealClient.passHeld = false;
      let held: Outcome;
      try {
        held = await play(plan.acts);
      } finally {
        RealClient.passHeld = true;
      }
      expect(held.kind === 'differ' ? [held.step, held.key] : held).toEqual([
        87,
        'connections',
      ]);
      const passed = await play(plan.acts);
      expect(passed.kind === 'differ' && passed.step <= 87).toBe(false);
    },
  );

  it.runIf(!!DEBUG)(
    'DEBUG',
    async () => {
      const [label, from] = (DEBUG as string).split('#');
      const all = function* (): Generator<Plan> {
        yield* sweepPlans();
        yield* enumeratedPlans();
        yield* filteredPlans(
          300,
          false,
          ['cut', 'evict', 'lineage'],
          7919,
          'write side',
        );
        yield* filteredPlans(
          300,
          true,
          ['cut', 'evict', 'lineage'],
          104723,
          'crashes',
        );
        yield* filteredPlans(
          300,
          true,
          ['evict', 'lineage'],
          15485867,
          'generations',
        );
      };
      let plan: Plan | undefined;
      for (const x of all())
        if (x.label === label) {
          plan = x;
          break;
        }
      const p = newPair();
      const lines: string[] = [];
      const show = (a: Act | string) => {
        if (p.m.step < Number(from ?? 0)) return;
        const mc = p.m.client as unknown as Record<string, any>;
        lines.push(
          `${p.m.step} ${typeof a === 'string' ? a : JSON.stringify(a)} | W=${p.m.waiters.map(settledText).join('/')}|${p.r.waiters.map(settledText).join('/')} M pr=${mc['pressed']} li=${mc['lastInst']} phase=${mc['phase']} ended=${mc['ended']} owed=${mc['owed']} live=${p.m.client.live()} conn=${p.m.conn?.id}:${p.m.conn?.up} pend=${pendingKeys(p.m.client.mem).join('+')} | R sub=${(p.r.real as any).handle?.submitted?.()} lan=${(p.r.real as any).handle?.landed?.()} pr=${(p.r.real as any).rPressed} inst=${p.r.real.session?.instance()} conn=${p.r.conn?.id}:${p.r.conn?.up} status=${(p.r.real.session as any)?.status()} ended=${p.r.client.ended} pend=${(
            (p.r.real as any).handle?.state().entries ?? []
          )
            .filter((e: any) => !e.verdict && !e.acked)
            .map((e: any) => e.env.version)
            .join(
              '+',
            )} outbox=${JSON.stringify(((p.r.real as any).outbox ?? []).map((x: any) => [x.up.t, x.up.w ? x.up.w.v : x.up.id]))} ents=${JSON.stringify(((p.r.real as any).handle?.state().entries ?? []).map((e: any) => [e.env.version, e.verdict ?? null, e.acked ?? null]))}`,
        );
      };
      p.onStep = show;
      for (const a of plan?.acts ?? []) {
        const out = await both(p, a);
        if (out) {
          show(a);
          lines.push(JSON.stringify(out));
          break;
        }
      }
      if (lines[lines.length - 1]?.startsWith('{') !== true) {
        const out = await settleBoth(p);
        show('settled');
        lines.push(JSON.stringify(out));
        lines.push(
          `WAITERS ${p.m.waiters.map(settledText).join(',')} | ${p.r.waiters.map(settledText).join(',')}`,
        );
      }
      const ws = new Map(
        p.m.storage.history
          .flatMap((b) => b.recs)
          .flatMap((r) =>
            r.k === 'write' ? [[writeKey(r.w), r.w] as const] : [],
          ),
      );
      const keys = [...ws.keys()];
      lines.push(
        `WRITES ${keys
          .map((k) => {
            let rc = '?';
            try {
              rc =
                p.r.real.tables.write(k).cites.join('+') +
                '/e' +
                p.r.real.tables.write(k).epoch;
            } catch {
              rc = '-';
            }
            const w = ws.get(k)!;
            return `${k}@${w.path}:m=${w.cites.join('+')}/e${w.epoch}:r=${rc}`;
          })
          .join(' ')}`,
      );
      lines.push(
        `FATES ${p.m.storage.history.map((b) => `[${b.boot}@${b.step}] ` + b.recs.map((r) => (r.k === 'write' ? `w:${writeKey(r.w)}` : r.k === 'adopted' ? `adopted:${r.gen.inst}${r.evidence ? ':ev' : ''}` : `${r.k}:${'key' in r ? r.key : ''}${'verdict' in r ? ':' + r.verdict : ''}`)).join(' ')).join(' | ')}`,
      );
      lines.push(
        `RECEIVED ${p.m.relay.received.map((r) => `${writeKey(r.env)}:${r.out}@${r.step}`).join(' ')}`,
      );
      lines.push(
        `MCONNS ${JSON.stringify(p.m.relay.everConns.map((c) => [c.id, c.log.slice(-12)]))}`,
      );
      lines.push(
        `RCONNS ${JSON.stringify(p.r.relay.everConns.map((c) => [c.id, c.log.slice(-12)]))}`,
      );
      expect(`${plan?.label}\n${lines.join('\n')}`).toBe('');
    },
    600000,
  );

  // a breaking edit in the real client's source, made and restored by a script: the runs that now differ
  it.runIf(!!BREAK)(
    'a breaking edit is seen',
    async () => {
      const t = tally();
      await sweep(take(sweepPlans(), 300), t);
      await sweep(
        filteredPlans(
          100,
          false,
          ['cut', 'evict', 'lineage'],
          7919,
          'write side',
        ),
        t,
      );
      await sweep(
        filteredPlans(
          100,
          true,
          ['cut', 'evict', 'lineage'],
          104723,
          'crashes',
        ),
        t,
      );
      expect(`${BREAK}\n${report(t)}`).toBe('');
    },
    1800000,
  );

  it.skipIf(OFF)(
    "closed by the lost-window seam: after a reboot in a lost seed's window, a write where that seed carried an own bumped write compares whole without its epoch and cites",
    async () => {
      const t = tally();
      const out = await play(
        findPlan(sweepPlans(), 'seed 104729 crash at 43').acts,
        t,
      );
      expect(out.kind === 'whole' ? 'whole' : JSON.stringify(out)).toBe(
        'whole',
      );
      expect(t.seamed).toBeGreaterThan(0);
    },
  );

  const clearInFlight = (after: readonly Act[]): Act[] => [
    { t: 'load' },
    { t: 'read' },
    { t: 'land' },
    { t: 'release' },
    ...connectAndInstall(),
    ...drain(),
    { t: 'peer', path: 'q', bump: false },
    { t: 'write', path: 'p', bump: false, schemaOk: true },
    { t: 'clear' },
    ...after,
  ];
  const f16 = clearInFlight([
    { t: 'relay', pick: 0.99 },
    { t: 'persist', n: 9 },
    { t: 'out' },
    { t: 'deliver' },
    { t: 'land' },
    { t: 'release' },
  ]);

  it.skipIf(OFF)(
    "with a batch in flight a clear leaves the real and the model's session both clearing, the connection up, until the wipe is stored; compared whole, and red against a model that ends at the call",
    async () => {
      const out = await play(f16);
      expect(out.kind === 'whole' ? 'whole' : JSON.stringify(out)).toBe(
        'whole',
      );
      const atCall = await play(f16, undefined, { mutant: 'clearEndsAtCall' });
      expect(atCall.kind === 'differ' ? atCall.key : atCall).toBe(
        'connections',
      );
    },
  );

  it.skipIf(OFF)(
    'the control of the clearing seam on notices: with the list sampled while the session clears, write side seed 205894 differs at the release after the clear; with the seam it compares whole',
    async () => {
      const plan = findPlan(
        filteredPlans(
          30,
          false,
          ['cut', 'evict', 'lineage'],
          7919,
          'write side',
        ),
        'seed 205894',
      );
      RealClient.quietWhileClearing = false;
      let loud: Outcome;
      try {
        loud = await play(plan.acts);
      } finally {
        RealClient.quietWhileClearing = true;
      }
      expect(loud.kind === 'differ' ? [loud.step, loud.key] : loud).toEqual([
        230,
        'notices',
      ]);
      const out = await play(plan.acts);
      expect(out.kind === 'whole' ? 'whole' : JSON.stringify(out)).toBe(
        'whole',
      );
    },
  );

  // a close while clearing, with the write's append out: on both sides the close hands nothing over and drops the
  // clear waiting behind that append, the append lands, and the next boot continues the same journal
  const closeWhileClearing = clearInFlight([
    { t: 'close' },
    { t: 'land' },
    { t: 'release' },
    { t: 'crash', inflightLands: true },
  ]);

  it.skipIf(OFF)(
    "close() while clearing, the write's append out: the clear is dropped, the append lands, and the next boot is the same origin with the write pending and then sent, on both sides; compared whole, and red against a model whose close keeps the wipe",
    async () => {
      const p = newPair();
      const out = await playOn(p, closeWhileClearing);
      expect(out.kind === 'whole' ? 'whole' : JSON.stringify(out)).toBe(
        'whole',
      );
      expect([p.m.boot, p.m.client.origin]).toEqual([2, 'c1']);
      expect(
        p.m.relay.received.some(
          (r) => writeKey(r.env) === 'c1@1' && r.out === 'admitted',
        ),
      ).toBe(true);
      const kept = await play(closeWhileClearing, undefined, {
        mutant: 'closeKeepsWipe',
      });
      expect(kept.kind === 'differ' ? kept.key : kept).toBe('batches');
    },
  );

  it.skipIf(OFF)(
    "the real journal's close as this comparison reaches it: only while clearing, with an append out, so no claim is issued inside it",
    async () => {
      const t = tally();
      await play(closeWhileClearing, t);
      expect([t.closes, [...t.handedAtClose]]).toEqual([1, []]);
    },
  );

  it.skipIf(OFF)(
    'the control of the lost-window seam: the same run with the seam off differs at the stored batches',
    async () => {
      LOST_WINDOW_SEAM.on = false;
      let out: Outcome;
      try {
        out = await play(
          findPlan(sweepPlans(), 'seed 104729 crash at 43').acts,
        );
      } finally {
        LOST_WINDOW_SEAM.on = true;
      }
      expect(out.kind === 'differ' ? [out.step, out.key] : out).toEqual([
        398,
        'batches',
      ]);
    },
  );
});
