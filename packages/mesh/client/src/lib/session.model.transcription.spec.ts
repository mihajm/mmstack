import { describe, expect, it } from 'vitest';
import {
  applyRecord,
  cloneState,
  coversAt,
  pendingKeys,
  quietApp,
  World,
  writeKey,
  type Act,
  type AppPlan,
  type Cfg,
  type Down,
  type Path,
  type Rec,
  type S,
  type Up,
  type Waiter,
} from './testing/session-journal-model';
import { RealClient, RealWorld } from './testing/session-transcription-world';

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

const BREAK = (
  globalThis as { process?: { env: Record<string, string | undefined> } }
).process?.env?.['MESH_TRANSCRIPTION_BREAK'];
const DEBUG = (
  globalThis as { process?: { env: Record<string, string | undefined> } }
).process?.env?.['MESH_TRANSCRIPTION_DEBUG'];
// a reading aid: every sweep ends red with its report (a passing test's console is not shown)
const REPORT = !!(
  globalThis as { process?: { env: Record<string, string | undefined> } }
).process?.env?.['MESH_TRANSCRIPTION_REPORT'];
const OFF = !!BREAK || !!DEBUG;
// the two sides follow different rules for a press made before a boot's first install. The model releases it at that install whatever the
// generation (it compares with the generation this session installed last, none at its start); the real keeps it
// when the welcome is the generation its journal holds (it compares with the journal's adopted generation). Such a
// press is dropped from both runs; the pin below plays one run with it kept
const SKIP_EARLY_PRESS = { on: true };
const installedInBoot = (p: Pair): boolean =>
  (p.m.client as unknown as { lastInst: string | null }).lastInst !== null;

// cites are compared as written (as sets); off, only by what they mean at the relay (the earlier seam)
const CITES_AS_WRITTEN = !(
  globalThis as { process?: { env: Record<string, string | undefined> } }
).process?.env?.['MESH_TRANSCRIPTION_MEANING'];

// the lost-window seam: a stored `write` record that BOTH sides' folds parked behind a lost seed at
// that record is compared without its epoch and cites. Off only in the control that shows the seam is what makes the
// seed 104729 runs whole
const LOST_WINDOW_SEAM = { on: true };
const lostWindow = (p: Pair): ReadonlySet<string> => {
  if (!LOST_WINDOW_SEAM.on) return new Set();
  const real = p.r.real.tables.lostWindow;
  return new Set([...p.mWindow].filter((k) => real.has(k)));
};
// the model's side of the window, read from its own fold: each group its client submits is folded record by record on
// a copy of the client's state, as its `submit` folds it, and a `write` record met while the copy holds a lost seed is
// one of the window's (testing/session-journal-model.ts, `applyRecord`, case 'write')
type ModelSubmit = {
  submit(group: readonly Rec[]): number[] | null;
  readonly mem: S;
  readonly cfg: Cfg;
};
const watched = new WeakSet<object>();
function watchLostWindow(p: Pair): void {
  const c = p.m.client as unknown as ModelSubmit;
  if (watched.has(c)) return;
  watched.add(c);
  const submit = c.submit.bind(c);
  c.submit = (group) => {
    const s = cloneState(c.mem);
    const parked: string[] = [];
    for (const r of group) {
      if (r.k === 'write' && !r.w.seed && s.lost) parked.push(writeKey(r.w));
      applyRecord(s, r, c.cfg);
    }
    const idx = submit(group);
    if (idx) for (const k of parked) p.mWindow.add(k);
    return idx;
  };
}
const seamedIn = (p: Pair): number => {
  const seam = lostWindow(p);
  return p.m
    .journals()
    .flatMap((st) => st.history.flatMap((b) => b.recs))
    .filter((r) => r.k === 'write' && seam.has(writeKey(r.w))).length;
};

const settledText = (w: { settled: Waiter['settled'] }): string =>
  w.settled.status === 'rejected'
    ? `rejected:${w.settled.reason}`
    : w.settled.status;

const canon = (_: string, v: unknown): unknown => {
  if (v instanceof Map) return [...v];
  if (v instanceof Set) return [...v];
  if (v && typeof v === 'object' && !Array.isArray(v))
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>).sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0,
      ),
    );
  return v;
};

// what an observer sees of a world so far: every frame each connection carried both ways, every frame the relay
// received with its outcome, the list as shown and its listings, the conflict notices, every stored batch (the boot
// that wrote it, the step it landed at, the step each record was submitted at, its records), and the acknowledgement
// API at every step (masked while the model's client has no running session). With `bare`, every cite is left out
function observed(
  w: World,
  api: string[],
  bare = false,
  seam: ReadonlySet<string> = new Set(),
): Record<string, string> {
  const up = (u: Up): Up =>
    u.t === 'env'
      ? { ...u, w: { ...u.w, cites: bare ? [] : [...u.w.cites].sort() } }
      : u;
  const cited = (xs: readonly string[]) => (bare ? [] : [...xs].sort());
  const down = (d: Down): Down =>
    d.t === 'peer'
      ? { ...d, cites: cited(d.cites) }
      : d.t === 'welcome' && d.writes
        ? {
            ...d,
            writes: d.writes.map((x) => ({ ...x, cites: cited(x.cites) })),
          }
        : d;
  return {
    connections: JSON.stringify(
      w.relay.everConns.map((c) => [
        c.id,
        c.log.map((e) =>
          'up' in e ? { ...e, up: up(e.up) } : { ...e, down: down(e.down) },
        ),
      ]),
      canon,
    ),
    received: w.relay.received
      .map(
        (r) =>
          `${r.conn}:${writeKey(r.env)}:${r.out}:${r.env.epoch}:${bare ? '' : [...r.env.cites].sort().join('+')}:${r.step}`,
      )
      .join(','),
    shown: JSON.stringify(w.app.shown, canon),
    listed: JSON.stringify(w.app.listed, canon),
    notices: JSON.stringify(w.app.notices, canon),
    batches: JSON.stringify(
      w
        .journals()
        .map((st) =>
          st.history.map((b) => [
            b.boot,
            b.step,
            (b.stamps ?? []).map((x) => x.step),
            normBatch(b.recs, bare, seam),
          ]),
        ),
      canon,
    ),
    api: api.join(','),
  };
}

// two seams on stored records. The own evidence: the real `adopted` records an entry only where the own sibling's
// epoch is above 0 (`ownEpochs`, op-sync.ts:1950); an entry at 0 raises no floor. A delta or up-to-date welcome:
// the model's carries receipts, the real wire's carries none (wire.ts, `WelcomeBody`), so an own write such a
// welcome names is acknowledged by its envelope in the delta, in the same batch, without the `receipt` flag (which
// counts only at an install that adopts another generation, never true of a delta). Group boundaries inside one batch
// are not compared: a batch lands whole
function normBatch(
  recs: readonly Rec[],
  bare: boolean,
  seam: ReadonlySet<string>,
): Rec[] {
  let snapshot = true;
  return recs.map((r): Rec => {
    if (r.k === 'adopted') {
      snapshot = !!r.evidence;
      return r.evidence
        ? { ...r, evidence: r.evidence.filter(([, e]) => e > 0) }
        : r;
    }
    if (r.k === 'acked' && r.receipt && !snapshot)
      return { k: 'acked', key: r.key };
    if (r.k === 'seed') return { ...r, conflicts: [...r.conflicts].sort() };
    if (r.k === 'write' && seam.has(writeKey(r.w))) {
      const { epoch: _epoch, cites: _cites, ...kept } = r.w;
      return { ...r, w: kept } as unknown as Rec;
    }
    if (r.k === 'write')
      return { ...r, w: { ...r.w, cites: bare ? [] : [...r.w.cites].sort() } };
    return r;
  });
}

type Pair = {
  readonly m: World;
  readonly r: RealWorld;
  readonly mApi: string[];
  readonly rApi: string[];
  // what each received frame's cites mean at the relay (the seam on cites), per world
  readonly mMean: string[];
  readonly rMean: string[];
  // the first step at which the cites as written differed (their meaning at the relay equal)
  cites?: string;
  // the held-edit rule: the boot of the hold and whether its last held edit was plain; the edits it dropped
  hold?: { boot: number; plain: boolean };
  dropped: number;
  presses: number;
  compactions: number;
  clearsAfterEnd: number;
  readonly reach: Set<string>;
  // the debug test's trace of every step, the settle's included
  onStep?: (a: Act) => void;
  // the own writes the model's fold parked behind a lost seed at their own `write` record (the lost-window seam)
  readonly mWindow: Set<string>;
  // the stored write records the lost-window seam left without epoch and cites, counted at the end of a run
  seamed: number;
};

// the seam on cites, by what they mean at the relay (`ToyRelay.outcome` and `applyRow`, testing/session-journal-model.ts):
// a write's cites decide two things there, whether the generation covers them (a `citation` refusal) and which
// register entries an admission supersedes (every sibling at its path of its own origin, or that it cites; a seed
// supersedes every path whatever it cites). Both are read against the relay as it stood just before it took the frame
type RelayAt = {
  readonly regs: ReadonlyMap<
    Path,
    readonly (readonly [string, string, number])[]
  >;
  readonly ev: ReturnType<World['relay']['genEvidence']>;
};
const relayAt = (w: World): RelayAt => {
  const r = w.relay;
  return {
    regs: new Map([...r.st.regs].map(([p, reg]) => [p, [...reg.sibs]])),
    ev: r.genEvidence(),
  };
};
const meaningOf = (at: RelayAt, rec: World['relay']['received'][number]) => {
  const w = rec.env;
  const covered = w.cites.every((k) => coversAt(at.ev, w.path, k));
  const superseded = w.seed
    ? 'every path'
    : (at.regs.get(w.path) ?? [])
        .filter(([o, k]) => o === w.o || w.cites.includes(k))
        .map(([, k]) => k)
        .sort()
        .join('+');
  return `${writeKey(w)}:${covered ? 'covered' : 'uncovered'}:${superseded}`;
};

const apiOf = (w: World, running: boolean): string => {
  const c = w.client;
  return running
    ? `${w.step}:${c.acked()}:${c.hasUnacked()}:${c.ready()}`
    : `${w.step}:-`;
};

type Outcome =
  | {
      readonly kind: 'whole';
      readonly steps: number;
      readonly cites?: string;
    }
  | { readonly kind: 'cut'; readonly step: number; readonly why: string }
  | {
      readonly kind: 'differ';
      readonly step: number;
      readonly act: string;
      // only the cites as written differ; what they mean at the relay is the same
      readonly citesOnly?: true;
      readonly key: string;
      readonly model: string;
      readonly real: string;
    };

function firstDiff(
  p: Pair,
  bare = false,
): { key: string; model: string; real: string } | null {
  const seam = lostWindow(p);
  const a = observed(p.m, p.mApi, bare, seam);
  const b = observed(p.r, p.rApi, bare, seam);
  a['cites'] = p.mMean.join(',');
  b['cites'] = p.rMean.join(',');
  for (const k of Object.keys(a))
    if (a[k] !== b[k]) {
      let i = 0;
      while (a[k][i] === b[k][i]) i++;
      return {
        key: k,
        model: a[k].slice(Math.max(0, i - 200), i + 300),
        real: b[k].slice(Math.max(0, i - 200), i + 300),
      };
    }
  return null;
}

// the held-edit rule (the shell mints one write per held segment, consecutive plain edits being one net
// change, an override its own; the model mints one per held edit): within one hold, a plain edit that follows a plain
// edit with no override between them is dropped from BOTH runs, so each hold holds one write per segment on both
// sides. It takes no draw from the schedule: the act is skipped where it stands
function dropsHeld(p: Pair, a: Act): boolean {
  const c = p.m.client;
  if (a.t === 'compact' && a.fails) {
    p.compactions++;
    return true;
  }
  if (a.t === 'clear' && c.journal?.failed) {
    p.clearsAfterEnd++;
    return true;
  }
  if (a.t === 'press' && SKIP_EARLY_PRESS.on && !installedInBoot(p)) {
    p.presses++;
    return true;
  }
  if (c.phase === 'running') {
    p.hold = undefined;
    return false;
  }
  if (a.t !== 'write') return false;
  if (p.hold?.boot !== p.m.boot) p.hold = { boot: p.m.boot, plain: false };
  if (!a.bump && p.hold.plain) {
    p.dropped++;
    return true;
  }
  p.hold.plain = !a.bump;
  return false;
}

// cites are compared by what they mean at the relay (`meaningOf`), never as written: the frames on the wire, the
// stored records and the received list are compared without them. Where the cites as written differ and the meaning
// is the same, the run goes on (noted as "whole, cites differ as written")
async function both(p: Pair, a: Act): Promise<Outcome | null> {
  if (dropsHeld(p, a)) return null;
  const running = p.m.client.phase === 'running';
  const c = p.m.client;
  if (a.t === 'crash' && c.journal && pendingKeys(c.mem).length)
    p.reach.add('a crash with a pending write');
  if (a.t === 'write' && c.phase !== 'running' && c.journal)
    p.reach.add('a held edit');
  const at = [relayAt(p.m), relayAt(p.r)] as const;
  const seen = [p.m.relay.received.length, p.r.relay.received.length];
  const upBefore = !!p.m.conn?.up;
  const bootBefore = p.m.boot;
  watchLostWindow(p);
  p.m.exec(a);
  // the press seam: a lost connection releases the real press, the model's survives it
  if (upBefore && !p.m.conn?.up && p.m.boot === bootBefore)
    p.m.client.pressed = false;
  // the step seam on waiters: the real session settles them after every change, the model's only at its release
  p.m.client.settleWaiters();
  await p.r.advance(a);
  if (p.r.cut) return { kind: 'cut', step: p.m.step, why: p.r.cut };
  const sent = LOST_WINDOW_SEAM.on
    ? [
        ...p.m.relay.received
          .slice(seen[0])
          .filter((x) => p.mWindow.has(writeKey(x.env))),
        ...p.r.relay.received
          .slice(seen[1])
          .filter((x) => p.r.real.tables.lostWindow.has(writeKey(x.env))),
      ]
    : [];
  if (sent.length)
    return {
      kind: 'differ',
      step: p.m.step,
      act: JSON.stringify(a),
      key: 'a write of a lost seed window was sent',
      model: sent.map((x) => writeKey(x.env)).join(','),
      real: '',
    };
  for (const x of p.m.relay.received.slice(seen[0]))
    p.mMean.push(meaningOf(at[0], x));
  for (const x of p.r.relay.received.slice(seen[1]))
    p.rMean.push(meaningOf(at[1], x));
  p.mApi.push(apiOf(p.m, p.m.client.phase === 'running' && running));
  p.rApi.push(apiOf(p.r, p.m.client.phase === 'running' && running));
  p.onStep?.(a);
  const d = firstDiff(p, true);
  if (d)
    return { kind: 'differ', step: p.m.step, act: JSON.stringify(a), ...d };
  const written = firstDiff(p, false);
  if (written && CITES_AS_WRITTEN)
    return {
      kind: 'differ',
      step: p.m.step,
      act: JSON.stringify(a),
      citesOnly: true,
      ...written,
    };
  if (!p.cites && written) p.cites = `step ${p.m.step}: ${written.key}`;
  return null;
}

// the world's `settle` (testing/session-journal-model.ts, `World.settle`), its choices read off the model's world and
// each act played on both
async function settleBoth(p: Pair, limit = 1000): Promise<Outcome | null> {
  let reauthors = 2;
  const w = p.m;
  const r = w.relay;
  for (let i = 0; i < limit; i++) {
    const c = w.client;
    const run = async (a: Act) => both(p, a);
    let out: Outcome | null;
    if (c.ended || c.journal?.failed || c.journal?.closed) {
      out = await run({
        t: 'crash',
        inflightLands: true,
        ...(c.ended === 'outdated' && w.clientSchema < r.schema
          ? { upgrade: true }
          : {}),
      });
      if (out) return out;
      continue;
    }
    if (c.phase === 'loading' || c.phase === 'reading') {
      out = await run({ t: c.phase === 'loading' ? 'load' : 'read' });
      if (out) return out;
      continue;
    }
    if (c.phase === 'birthing') {
      out = (await run({ t: 'land' })) ?? (await run({ t: 'release' }));
      if (out) return out;
      continue;
    }
    if (r.compacting) {
      out = await run({ t: 'compacting', on: false });
      if (out) return out;
    }
    if (!w.conn?.up) {
      out = await run({ t: 'connect' });
      if (out) return out;
      continue;
    }
    const j = c.journal;
    if (j?.inflight) {
      out = await run({ t: 'land' });
      if (out) return out;
    }
    out = await run({ t: 'release' });
    if (out) return out;
    const next: Act | null = r.hasFrames()
      ? { t: 'relay' }
      : r.durable < r.rows.length
        ? { t: 'persist', n: 99 }
        : r.canRelease()
          ? { t: 'out' }
          : w.conn?.toClient.length
            ? { t: 'deliver' }
            : null;
    if (next) {
      out = await run(next);
      if (out) return out;
      continue;
    }
    if (c.conflicts().length) {
      const how = reauthors-- > 0 ? 'reauthor' : 'discard';
      out = await run({ t: 'answer', pick: 0, how });
      if (out) return out;
      continue;
    }
    if (c.unstored().length) {
      out = await run({ t: 'dismiss', pick: 0 });
      if (out) return out;
      continue;
    }
    if (j?.inflight || !j?.allDurable() || r.queue.length) continue;
    if (!c.pressed) {
      out = await run({ t: 'press', on: true });
      if (out) return out;
      continue;
    }
    if (c.ready()) return null;
    if (pendingKeys(c.mem).length === 0 && !w.conn?.toClient.length)
      return null;
  }
  return null;
}

// `cfg` is the model's alone (a mutant of the model, to show a pin sees it); the real world always runs `{}`
const newPair = (cfg: Cfg = {}): Pair => ({
  m: new World(cfg, quietApp),
  r: new RealWorld({}, quietApp),
  mApi: [],
  rApi: [],
  mMean: [],
  rMean: [],
  dropped: 0,
  presses: 0,
  compactions: 0,
  clearsAfterEnd: 0,
  reach: new Set(),
  mWindow: new Set(),
  seamed: 0,
});

// what a run reached, read off the model's world (in a run compared whole, the same as the real one's)
function reached(p: Pair): Set<string> {
  const w = p.m;
  const recs = w.storage.history.flatMap((b) => b.recs);
  const insts = new Set(
    recs.flatMap((r) => (r.k === 'adopted' ? [r.gen.inst] : [])),
  );
  if (insts.size > 1) p.reach.add('an install of another generation');
  if (w.relay.received.some((r) => r.env.seed && r.out === 'admitted'))
    p.reach.add('a seed admitted');
  if (
    recs.some(
      (r) =>
        r.k === 'judged' &&
        ['seeded', 'order', 'fenced', 'superseded'].includes(r.verdict) &&
        recs.some((x) => x.k === 'seed' && x.key === r.key),
    )
  )
    p.reach.add('a seed lost');
  if (
    w.relay.received.some((r) =>
      ['citation', 'epoch-bump', 'compacting', 'order', 'schema'].includes(
        r.out,
      ),
    )
  )
    p.reach.add('a refusal');
  if (recs.some((r) => r.k === 'answered')) p.reach.add('a conflict answered');
  for (const r of recs)
    if (
      r.k === 'judged' &&
      ['uncovered', 'citation', 'epoch-bump'].includes(r.verdict)
    )
      p.reach.add(`a conflict ${r.verdict}`);
  if (
    w.relay.received.some(
      (r) => r.out === 'admitted' && !r.env.seed && r.inst !== r.env.inst,
    )
  )
    p.reach.add('a write replayed into another generation admitted');
  for (const b of w.barredKeys)
    p.reach.add(
      b.byCut
        ? 'a write barred by the bound from the cut'
        : 'a write barred below its maximum',
    );
  if (recs.some((r) => r.k === 'reported'))
    p.reach.add('an unstored entry dismissed');
  return p.reach;
}

async function play(
  acts: readonly Act[],
  t?: Tally,
  cfg: Cfg = {},
): Promise<Outcome> {
  const p = newPair(cfg);
  const out = await playOn(p, acts, t);
  if (t) {
    const disk = p.r.real.disk;
    t.closes += disk.closes;
    for (const k of disk.handedAtClose)
      t.handedAtClose.set(k, (t.handedAtClose.get(k) ?? 0) + 1);
    t.dropped += p.dropped;
    t.presses += p.presses;
    t.compactions += p.compactions;
    t.clearsAfterEnd += p.clearsAfterEnd;
    t.seamed += p.seamed;
  }
  return out;
}
async function playOn(
  p: Pair,
  acts: readonly Act[],
  t?: Tally,
): Promise<Outcome> {
  for (const a of acts) {
    const out = await both(p, a);
    if (out) return out;
  }
  const out = await settleBoth(p);
  p.seamed = seamedIn(p);
  if (out) return out;
  const mw = p.m.waiters.map(settledText).join(',');
  const rw = p.r.waiters.map(settledText).join(',');
  if (mw !== rw)
    return {
      kind: 'differ',
      step: p.m.step,
      act: 'end',
      key: 'waiters',
      model: mw,
      real: rw,
    };
  if (t) for (const x of reached(p)) t.reach.set(x, (t.reach.get(x) ?? 0) + 1);
  return {
    kind: 'whole',
    steps: p.m.step,
    ...(p.cites ? { cites: p.cites } : {}),
  };
}

// ---- re-declared from session-journal.model.spec.ts, lines 450 to 1679 and 1696 to 1737 (rngOf, pathOf, PLAIN,
// OPENINGS, secondEnding, drain, connectAndInstall, newLineageInstall, chain, twoWrites, schedule, floorsRound,
// floorsChoices, conflictChoices, planOf, withDismissals, withPolicy), unchanged; the sweep's enumerations that call
// the model's `run` (lines 1680 to 1694) are re-declared below as plans
function rngOf(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pathOf = (r: number): Path => (r < 0.6 ? 'p' : 'q');

type Draw = (rng: () => number, crashes: boolean) => Act | Act[];
const PLAIN: [number, Draw][] = [
  [
    14,
    (r) => ({
      t: 'write',
      path: pathOf(r()),
      bump: r() < 0.35,
      schemaOk: r() < 0.94,
    }),
  ],
  [14, () => ({ t: 'release' })],
  [10, () => ({ t: 'land' })],
  [10, (r) => ({ t: 'relay', pick: r() })],
  [7, (r) => ({ t: 'persist', n: 1 + Math.floor(r() * 3) })],
  [10, () => ({ t: 'out' })],
  [
    11,
    (r) =>
      r() < 0.5 ? [{ t: 'deliver' }, { t: 'release' }] : { t: 'deliver' },
  ],
  [4, (r) => ({ t: 'peer', path: pathOf(r()), bump: r() < 0.5 })],
  [
    4,
    (r) => {
      const x = r();
      const policy = x < 0.6 ? 'replay' : 'discard';
      // half the cuts collect the evidence of one path
      const y = (x * 1e4) % 1;
      return y < 0.5
        ? { t: 'cut', policy, drop: pathOf(y * 2) }
        : { t: 'cut', policy };
    },
  ],
  [2, () => ({ t: 'drop' })],
  [7, () => ({ t: 'connect' })],
  [
    3,
    (r) => {
      const pick = r();
      // a third of the answers name a conflict held on storage, offered or not
      const answer: Act = {
        t: 'answer',
        pick,
        how: r() < 0.4 ? 'discard' : 'reauthor',
        ...((pick * 1e3) % 1 < 0.33 ? { stored: true } : {}),
      };
      // half the time a waiter is made and a release runs before the answer lands
      return (pick * 1e4) % 1 < 0.5
        ? [answer, { t: 'wait' }, { t: 'release' }]
        : answer;
    },
  ],
  [2, () => ({ t: 'wait' })],
  [5, (r) => ({ t: 'compacting', on: r() < 0.5 })],
  [2, (r) => ({ t: 'press', on: r() < 0.5 })],
  [0.5, (r) => ({ t: 'lineage', empty: r() < 0.5 })],
  [1, () => ({ t: 'evict' })],
  [0.5, (r) => ({ t: 'fail', landed: r() < 0.5 })],
  [
    2.5,
    (r, crashes) =>
      crashes
        ? { t: 'crash', inflightLands: r() < 0.5, keepConn: r() < 0.3 }
        : { t: 'release' },
  ],
  [0.8, (r, crashes) => (crashes ? { t: 'relayCrash' } : { t: 'out' })],
  [3, () => ({ t: 'load' })],
  [3, (r) => ({ t: 'read', unreadable: r() < 0.08 })],
  [3.5, (r) => ({ t: 'compact', fails: r() < 0.04, prune: r() < 0.7 })],
  [0.25, () => ({ t: 'clear' })],
];
// shaped openings for rare shapes, each played into whatever state the run is in; every sweep also plays each
// opening forced into some runs
const OPENINGS: [number, Draw][] = [
  // the host refuses one frame and admits the next, and the refusal's record may be lost
  [
    0.8,
    (r, crashes) => [
      ...twoWrites('p', 'q'),
      { t: 'compacting', on: true },
      { t: 'relay', pick: r() },
      { t: 'compacting', on: false },
      { t: 'relay', pick: r() },
      { t: 'deliver' },
      ...(crashes
        ? ([
            { t: 'crash', inflightLands: false },
            { t: 'load' },
            { t: 'read' },
            { t: 'connect' },
            { t: 'relay', pick: 0.99 },
            { t: 'persist', n: 9 },
            { t: 'out' },
            { t: 'deliver' },
            { t: 'land' },
            { t: 'release' },
            { t: 'relay', pick: 0.99 },
            { t: 'deliver' },
            { t: 'release' },
          ] as Act[])
        : ([{ t: 'land' }] as Act[])),
    ],
  ],
  // a write (or a chain of two) whose predecessor is refused while it waits offline across a cut
  [
    0.6,
    (r) => [
      ...(r() < 0.5 ? chain(3) : twoWrites('p', 'p')),
      { t: 'compacting', on: true },
      { t: 'relay', pick: r() },
      { t: 'deliver' },
      { t: 'drop' },
      { t: 'compacting', on: false },
      { t: 'land' },
      { t: 'release' },
      { t: 'land' },
      ...(r() < 0.6 ? ([{ t: 'cut', policy: 'replay' }] as Act[]) : []),
      { t: 'connect' },
    ],
  ],
  // a bumped write acknowledged in a lineage at index 0, then a new lineage at index 0, then a write at that path
  [
    0.5,
    () => [
      ...newLineageInstall(),
      { t: 'write', path: 'p', bump: true, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'land' },
      ...newLineageInstall(),
      { t: 'write', path: 'p', bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
    ],
  ],
  // a crash that keeps the connection with a frame on it; the reboot's hello is taken before that frame
  [
    0.5,
    (r, crashes) =>
      crashes
        ? [
            { t: 'drop' },
            { t: 'connect' },
            { t: 'relay', pick: 0.99 },
            { t: 'persist', n: 9 },
            { t: 'out' },
            { t: 'deliver' },
            { t: 'land' },
            { t: 'release' },
            { t: 'write', path: 'p', bump: false, schemaOk: true },
            { t: 'land' },
            { t: 'release' },
            { t: 'crash', inflightLands: true, keepConn: true },
            { t: 'load' },
            { t: 'read' },
            { t: 'land' },
            { t: 'release' },
            { t: 'connect' },
            { t: 'relay', pick: 0.99 },
            { t: 'persist', n: 9 },
            { t: 'out' },
            { t: 'relay', pick: 0 },
            { t: 'deliver' },
            { t: 'land' },
            { t: 'release' },
          ]
        : [{ t: 'release' }],
  ],
  // an own write refused for a peer's bump, its conflict discarded, and a waiter made before the answer lands
  [
    0.6,
    (r) => [
      ...drain(),
      { t: 'peer', path: 'p', bump: true },
      { t: 'write', path: 'p', bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      { t: 'answer', pick: r(), how: 'discard' },
      { t: 'wait' },
      { t: 'release' },
    ],
  ],
  // a bumped write acknowledged, then a compaction while it still holds a floor
  [
    0.6,
    (r) => [
      { t: 'connect' },
      ...drain(),
      { t: 'write', path: pathOf(r()), bump: true, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'compact', fails: false, prune: r() < 0.7 },
    ],
  ],
  // a refusal makes a snapshot owed; a write is handed over behind the hello; the host refuses it at once while the
  // snapshot is on its way, and the snapshot installs on the same connection before the refusal is taken
  [
    0.6,
    () => [
      ...drain(),
      { t: 'write', path: 'q', bump: false, schemaOk: false },
      { t: 'land' },
      { t: 'release' },
      { t: 'relay', pick: 0.99 },
      { t: 'deliver' },
      { t: 'write', path: 'p', bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'land' },
      { t: 'release' },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'compacting', on: true },
      { t: 'relay', pick: 0.99 },
      { t: 'compacting', on: false },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      { t: 'relay', pick: 0.99 },
    ],
  ],
  // a version gap stalls the settled prefix; a replayed pair goes out, the first is admitted and the connection is
  // lost before its echo; the reconnect's delta names it, and the second is pre-checked against that delta
  [
    0.5,
    () => [
      { t: 'drop' },
      { t: 'connect' },
      ...drain(),
      { t: 'write', path: 'q', bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'compacting', on: true },
      { t: 'relay', pick: 0.99 },
      { t: 'compacting', on: false },
      ...drain(),
      { t: 'drop' },
      ...twoWrites('p', 'p'),
      { t: 'cut', policy: 'replay' },
      ...connectAndInstall(),
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'drop' },
      ...connectAndInstall(),
    ],
  ],
  // an own write admitted in one lineage, a new lineage, a write citing it, a cut that collects its path: the old
  // lineage's settled prefix is no evidence in the new one
  [
    0.5,
    () => [
      { t: 'drop' },
      { t: 'connect' },
      ...drain(),
      { t: 'write', path: 'p', bump: false, schemaOk: true },
      ...drain(),
      { t: 'lineage' },
      ...connectAndInstall(),
      { t: 'drop' },
      { t: 'write', path: 'p', bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'peer', path: 'p', bump: false },
      { t: 'cut', policy: 'replay', drop: 'p' },
      ...connectAndInstall(),
    ],
  ],
  // an own write admitted, the next one made offline cites it, a peer bump and a cut collect its path: only the
  // settled prefix, ending exactly at the cited version, covers it
  [
    0.5,
    () => [
      { t: 'drop' },
      { t: 'connect' },
      ...drain(),
      { t: 'write', path: 'p', bump: false, schemaOk: true },
      ...drain(),
      { t: 'drop' },
      { t: 'write', path: 'p', bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'peer', path: 'p', bump: true },
      { t: 'cut', policy: 'replay', drop: 'p' },
      ...connectAndInstall(),
    ],
  ],
  // the relay dies with an admission that was not durable yet
  [
    0.6,
    (r, crashes) => [
      { t: 'relay', pick: r() },
      crashes ? { t: 'relayCrash' } : { t: 'out' },
    ],
  ],
  // a room stored as empty: a seed carrying an offline write, a dependent minted behind it, the seed admitted
  [
    0.4,
    (r) => [
      { t: 'drop' },
      { t: 'write', path: pathOf(r()), bump: r() < 0.4, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'lineage', empty: true },
      ...connectAndInstall(),
      { t: 'write', path: pathOf(r()), bump: r() < 0.4, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      ...drain(),
    ],
  ],
  // a peer creates the room first: the seed hears seeded, its carried entry and its dependent are discarded
  [
    0.4,
    (r) => [
      { t: 'drop' },
      { t: 'write', path: 'p', bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'lineage', empty: true },
      ...connectAndInstall(),
      { t: 'write', path: 'q', bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'peer', path: pathOf(r()), bump: false },
      ...drain(),
    ],
  ],
  // a crashed boot's seed still in flight when a peer creates the room: the reboot finds it contested and sends it
  // again, and the relay's answer decides
  [
    0.4,
    (r, crashes) => [
      { t: 'lineage', empty: true },
      ...connectAndInstall(),
      ...(crashes
        ? ([
            { t: 'crash', inflightLands: true, keepConn: r() < 0.5 },
            { t: 'load' },
            { t: 'read' },
            { t: 'land' },
            { t: 'release' },
          ] as Act[])
        : ([{ t: 'drop' }] as Act[])),
      { t: 'peer', path: 'p', bump: false },
      { t: 'connect' },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'relay', pick: 0 },
      ...drain(),
    ],
  ],
  // an empty room evicted on disconnect while its seed is pending: the next join creates a new lineage and a new
  // seed supersedes the old one
  [
    0.4,
    (r) => [
      { t: 'lineage', empty: true },
      ...connectAndInstall(),
      { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'drop' },
      { t: 'evict' },
      ...connectAndInstall(),
      ...drain(),
    ],
  ],
  // the seed's admission is lost in a relay crash: the room is empty again, the seed is still pending and goes again
  [
    0.4,
    (r, crashes) => [
      { t: 'lineage', empty: true },
      ...connectAndInstall(),
      { t: 'relay', pick: 0.99 },
      crashes ? { t: 'relayCrash' } : { t: 'drop' },
      ...(r() < 0.5 ? ([{ t: 'peer', path: 'q', bump: false }] as Act[]) : []),
      ...connectAndInstall(),
      ...drain(),
    ],
  ],
  // a live seed carrying a refused write (a conflict for a peer's bump, or a schema refusal), then a crash before its
  // acknowledgement: the reboot settles it, and the conflict is subsumed
  [
    0.4,
    (r, crashes) => [
      ...drain(),
      { t: 'write', path: 'p', bump: false, schemaOk: r() < 0.6 },
      { t: 'land' },
      { t: 'release' },
      { t: 'peer', path: 'p', bump: true },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      { t: 'lineage', empty: true },
      ...connectAndInstall(),
      { t: 'relay', pick: 0.99 },
      ...(crashes
        ? ([
            { t: 'crash', inflightLands: true, keepConn: r() < 0.3 },
            { t: 'load' },
            { t: 'read' },
            { t: 'land' },
            { t: 'release' },
          ] as Act[])
        : []),
      ...connectAndInstall(),
      ...drain(),
    ],
  ],
  // the seed never reaches the relay, a peer fills the room and a cut makes a new instance: the seed is fenced
  [
    0.4,
    (r) => [
      { t: 'lineage', empty: true },
      ...connectAndInstall(),
      { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'drop' },
      { t: 'peer', path: 'p', bump: false },
      { t: 'cut', policy: r() < 0.5 ? 'replay' : 'discard' },
      ...connectAndInstall(),
      ...drain(),
    ],
  ],
  // the seed admitted and its echo lost; a cut: the newer generation's receipts name it, and the dependent goes on
  // as an ordinary write of the seed's generation
  [
    0.4,
    (r) => [
      { t: 'lineage', empty: true },
      ...connectAndInstall(),
      { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'drop' },
      { t: 'cut', policy: r() < 0.7 ? 'replay' : 'discard' },
      ...connectAndInstall(),
      ...drain(),
    ],
  ],
  // the host refuses the seed in an empty room; a write made after the loss waits for the next welcome
  [
    0.4,
    (r) => [
      { t: 'drop' },
      { t: 'write', path: 'p', bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'lineage', empty: true },
      ...connectAndInstall(),
      { t: 'compacting', on: true },
      { t: 'relay', pick: 0.99 },
      { t: 'compacting', on: false },
      { t: 'deliver' },
      { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      ...(r() < 0.5 ? ([{ t: 'peer', path: 'q', bump: false }] as Act[]) : []),
      ...drain(),
    ],
  ],
  // a conflict carried by a seed whose group is submitted and not landed: answers and a waiter in that window
  [
    0.4,
    (r) => [
      ...drain(),
      { t: 'peer', path: 'p', bump: true },
      { t: 'write', path: 'p', bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      { t: 'lineage', empty: true },
      { t: 'connect' },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'answer', pick: r(), how: 'reauthor', stored: true },
      { t: 'answer', pick: r(), how: 'discard' },
      { t: 'wait' },
      { t: 'release' },
      ...drain(),
    ],
  ],
  // a seed's echo taken and its acked not yet landed while a dependent waits; a release runs before the land
  [
    0.4,
    (r) => [
      { t: 'drop' },
      { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'lineage', empty: true },
      ...connectAndInstall(),
      { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'release' },
      ...drain(),
    ],
  ],
  // a live conflict carried by a seed the host refuses; an answer may be tried while it is hidden; the
  // next installing welcome may be the same instance, a new lineage (evicted room) or a room a peer filled
  [
    0.4,
    (r) => [
      ...drain(),
      { t: 'peer', path: 'p', bump: true },
      { t: 'write', path: 'p', bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      { t: 'lineage', empty: true },
      ...connectAndInstall(),
      { t: 'compacting', on: true },
      { t: 'relay', pick: 0.99 },
      { t: 'compacting', on: false },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      ...(r() < 0.6
        ? ([
            {
              t: 'answer',
              pick: r(),
              how: r() < 0.5 ? 'reauthor' : 'discard',
              stored: true,
            },
          ] as Act[])
        : []),
      ...(r() < 0.3
        ? ([{ t: 'drop' }, { t: 'evict' }, { t: 'connect' }] as Act[])
        : r() < 0.5
          ? ([{ t: 'peer', path: 'q', bump: false }] as Act[])
          : []),
      ...drain(),
    ],
  ],
  // a seed (carrying a live conflict half the time) hears 'seeded', a write is made before the
  // snapshot that loss asks for installs; the next installing welcome is the debt answer (not empty) or a new empty
  // lineage's, whose seed holds what the store still holds
  [
    0.4,
    (r) => [
      ...(r() < 0.5
        ? ([
            { t: 'peer', path: 'p', bump: true },
            { t: 'write', path: 'p', bump: false, schemaOk: true },
            { t: 'land' },
            { t: 'release' },
            { t: 'relay', pick: 0.99 },
            { t: 'persist', n: 9 },
            { t: 'out' },
            { t: 'out' },
            { t: 'deliver' },
            { t: 'deliver' },
            { t: 'land' },
            { t: 'release' },
          ] as Act[])
        : []),
      { t: 'drop' },
      { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'lineage', empty: true },
      ...connectAndInstall(),
      { t: 'peer', path: 'p', bump: false },
      { t: 'persist', n: 9 },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      ...(r() < 0.5
        ? ([{ t: 'lineage', empty: true }, { t: 'connect' }] as Act[])
        : []),
      ...drain(),
    ],
  ],
  // across a reboot: a seed carrying an offline write (and a live conflict half the time) with a dependent
  // hears 'seeded'; a crash; the reboot's first welcome is the room the peer filled (a snapshot that is not empty) or a
  // new empty lineage's
  [
    0.4,
    (r) => [
      ...(r() < 0.5
        ? ([
            { t: 'peer', path: 'p', bump: true },
            { t: 'write', path: 'p', bump: false, schemaOk: true },
            { t: 'land' },
            { t: 'release' },
            { t: 'relay', pick: 0.99 },
            { t: 'persist', n: 9 },
            { t: 'out' },
            { t: 'out' },
            { t: 'deliver' },
            { t: 'deliver' },
            { t: 'land' },
            { t: 'release' },
          ] as Act[])
        : []),
      { t: 'drop' },
      { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'lineage', empty: true },
      ...connectAndInstall(),
      { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'peer', path: 'p', bump: false },
      { t: 'persist', n: 9 },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      { t: 'crash', inflightLands: r() < 0.5, keepConn: r() < 0.3 },
      ...(r() < 0.5 ? ([{ t: 'lineage', empty: true }] as Act[]) : []),
      { t: 'load' },
      { t: 'read' },
      { t: 'land' },
      { t: 'release' },
      ...connectAndInstall(),
      ...drain(),
    ],
  ],
  // contested: the host refuses a seed carrying an offline write; a peer fills the room; the debt answer
  // (a snapshot of the same instance that is not empty) replaces the store; a write may follow (its content is in the
  // store); then the resend hears 'seeded', or a new empty lineage supersedes the seed first; after 'seeded' a new empty
  // lineage may come before the next snapshot
  [
    0.4,
    (r) => [
      { t: 'drop' },
      { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'lineage', empty: true },
      ...connectAndInstall(),
      { t: 'compacting', on: true },
      { t: 'relay', pick: 0.99 },
      { t: 'compacting', on: false },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      { t: 'peer', path: 'p', bump: false },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      ...(r() < 0.5
        ? ([
            { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
            { t: 'land' },
            { t: 'release' },
          ] as Act[])
        : []),
      ...(r() < 0.3
        ? ([{ t: 'lineage', empty: true }, { t: 'connect' }] as Act[])
        : ([
            { t: 'relay', pick: 0.99 },
            { t: 'persist', n: 9 },
            { t: 'out' },
            { t: 'deliver' },
            { t: 'land' },
            { t: 'release' },
            ...(r() < 0.5
              ? ([{ t: 'lineage', empty: true }, { t: 'connect' }] as Act[])
              : []),
          ] as Act[])),
      ...drain(),
    ],
  ],
  // a migration cut leaves an empty room empty with a newer schema version. Half the runs cut
  // before the hello, which the relay rejects `schema`; half cut after the hello was judged at the old version, so the
  // cut's empty welcome supersedes the seed the hello's welcome minted and the new seed (carrying a pending write,
  // sometimes with a dependent and a waiter) is dropped `schema`. Either way the session ends as outdated; sometimes
  // the ended boot is told to reconnect; then the same client boots again, or one with the newer schema, sometimes
  // after a peer filled the room. Weight 0: only forced, so no other run's schedule changes
  [
    0,
    (r) => [
      { t: 'drop' },
      { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'lineage', empty: true },
      ...(r() < 0.5
        ? ([
            { t: 'cut', policy: 'replay', migrate: true },
            ...connectAndInstall(),
          ] as Act[])
        : ([
            { t: 'connect' },
            { t: 'relay', pick: 0.99 },
            { t: 'cut', policy: 'replay', migrate: true },
            { t: 'persist', n: 9 },
            { t: 'out' },
            { t: 'out' },
            { t: 'deliver' },
            { t: 'deliver' },
            { t: 'land' },
            { t: 'release' },
            { t: 'land' },
            { t: 'release' },
          ] as Act[])),
      ...(r() < 0.6
        ? ([
            { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
            { t: 'land' },
            { t: 'release' },
          ] as Act[])
        : []),
      ...(r() < 0.5 ? ([{ t: 'wait' }] as Act[]) : []),
      { t: 'relay', pick: 0.99 },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      ...(r() < 0.5
        ? ([
            { t: 'drop' },
            { t: 'connect' },
            { t: 'relay', pick: 0.99 },
            { t: 'persist', n: 9 },
            { t: 'out' },
            { t: 'deliver' },
            { t: 'release' },
          ] as Act[])
        : []),
      ...(r() < 0.4
        ? ([
            { t: 'peer', path: 'q', bump: false },
            { t: 'persist', n: 9 },
          ] as Act[])
        : []),
      ...((upgrade: boolean, second: number): Act[] => [
        ...secondEnding(second),
        {
          t: 'crash',
          inflightLands: true,
          ...(upgrade ? { upgrade: true } : {}),
        },
      ])(r() < 0.5, r()),
      { t: 'load' },
      { t: 'read' },
      { t: 'land' },
      { t: 'release' },
      ...connectAndInstall(),
      ...drain(),
    ],
  ],
  // a seed handed over on a connection the crash keeps, then a boot of the newer schema
  // (no migration) whose hello the relay takes before or after the old copy; displacement decides whether the old
  // copy can still be admitted. Weight 0: only forced, so no other run's schedule changes
  [
    0,
    (r) => [
      { t: 'drop' },
      { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'lineage', empty: true },
      { t: 'connect' },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      ...(r() < 0.6
        ? ([
            { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
            { t: 'land' },
            { t: 'release' },
          ] as Act[])
        : []),
      {
        t: 'crash',
        inflightLands: r() < 0.5,
        upgrade: true,
        keepConn: true,
      },
      { t: 'load' },
      { t: 'read' },
      { t: 'land' },
      { t: 'release' },
      { t: 'connect' },
      ...(r() < 0.5
        ? ([
            { t: 'relay', pick: 0.99 },
            { t: 'persist', n: 9 },
            { t: 'out' },
            { t: 'deliver' },
            { t: 'land' },
            { t: 'release' },
            { t: 'relay', pick: 0 },
            { t: 'persist', n: 9 },
          ] as Act[])
        : ([
            { t: 'relay', pick: 0 },
            { t: 'persist', n: 9 },
          ] as Act[])),
      ...drain(),
    ],
  ],
  // as above, but the upgraded boot's hello is taken first and
  // its new seed is handed over and admitted (raising the room's version) before the relay takes the old seed's copy
  // from the kept connection, so a relay that keeps a displaced connection drops that copy `schema`. Weight 0: only
  // forced, so no other run's schedule changes
  [
    0,
    (r) => [
      { t: 'drop' },
      { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'lineage', empty: true },
      { t: 'connect' },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      ...(r() < 0.6
        ? ([
            { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
            { t: 'land' },
            { t: 'release' },
          ] as Act[])
        : []),
      {
        t: 'crash',
        inflightLands: r() < 0.5,
        upgrade: true,
        keepConn: true,
      },
      { t: 'load' },
      { t: 'read' },
      { t: 'land' },
      { t: 'release' },
      { t: 'connect' },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      { t: 'land' },
      { t: 'release' },
      { t: 'relay', pick: 0.99 },
      { t: 'relay', pick: 0 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'out' },
      ...drain(),
    ],
  ],
  // openings 29 and 30 are forced only (weight 0: no random schedule draws them, so every seeded schedule from before
  // them is unchanged). The host refuses one frame and admits the next, and both answers are lost with the
  // connection, no crash: the reconnect's welcome is a delta, which the replay bar does not read, so the refused
  // write is sent again and hears `order` behind the admitted version
  [
    0,
    () => [
      ...connectAndInstall(),
      ...drain(),
      ...twoWrites('p', 'q'),
      { t: 'compacting', on: true },
      { t: 'relay', pick: 0.99 },
      { t: 'compacting', on: false },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'drop' },
      { t: 'connect' },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      { t: 'relay', pick: 0.99 },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'release' },
      { t: 'land' },
      { t: 'release' },
      ...connectAndInstall(),
      ...drain(),
    ],
  ],
  // the same refusal and admission, lost with the connection, then a replay cut: the new generation has admitted
  // nothing of the origin, so only the bound from the cut bars the refused write at the snapshot
  [
    0,
    () => [
      ...connectAndInstall(),
      ...drain(),
      ...twoWrites('p', 'q'),
      { t: 'compacting', on: true },
      { t: 'relay', pick: 0.99 },
      { t: 'compacting', on: false },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'drop' },
      { t: 'cut', policy: 'replay' },
      ...connectAndInstall(),
      ...drain(),
    ],
  ],
  // openings 31 and 32 are forced only as well. A verdict stored for a later write before the verdict of an earlier
  // one: the earlier write bumps at p, where the host lets no client bump, so only the relay refuses it, after the
  // install hands it over; the later one cites an own value at q that a peer superseded before the cut, so the
  // install itself judges it. Two conflicts are held, stored out of write order
  [
    0,
    () => [
      ...connectAndInstall(),
      ...drain(),
      { t: 'write', path: 'q', bump: false, schemaOk: true },
      ...drain(),
      { t: 'policy', path: 'p', bump: false },
      { t: 'drop' },
      { t: 'write', path: 'p', bump: true, schemaOk: true },
      { t: 'write', path: 'q', bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'land' },
      { t: 'release' },
      { t: 'peer', path: 'q', bump: true },
      { t: 'cut', policy: 'replay', drop: 'q' },
      ...connectAndInstall(),
      ...drain(),
    ],
  ],
  // an eject with nothing outstanding: everything settles, then a migration cut ends the boot as outdated; a waiter
  // made after the ending resolves
  [
    0,
    () => [
      ...connectAndInstall(),
      ...drain(),
      ...drain(),
      { t: 'cut', policy: 'replay', migrate: true },
      ...drain(),
      { t: 'wait' },
      { t: 'release' },
    ],
  ],
];
// the first ending stands: an ended session meets a second ending (a failing compaction, a clear),
// with waiters before and after it
function secondEnding(x: number): Act[] {
  if (x < 0.3)
    return [
      { t: 'compact', fails: true, prune: true },
      { t: 'wait' },
      { t: 'release' },
    ];
  if (x < 0.5)
    return [{ t: 'wait' }, { t: 'clear' }, { t: 'wait' }, { t: 'release' }];
  if (x < 0.6)
    return [
      { t: 'wait' },
      { t: 'compact', fails: true, prune: false },
      { t: 'wait' },
      { t: 'release' },
    ];
  return [];
}
// a few rounds that let pending work settle when the connection is up
function drain(): Act[] {
  return Array.from({ length: 3 }, (): Act[] => [
    { t: 'land' },
    { t: 'release' },
    { t: 'relay', pick: 0.99 },
    { t: 'persist', n: 9 },
    { t: 'out' },
    { t: 'out' },
    { t: 'deliver' },
    { t: 'deliver' },
    { t: 'land' },
    { t: 'release' },
  ]).flat();
}
function connectAndInstall(): Act[] {
  return [
    { t: 'connect' },
    { t: 'relay', pick: 0.99 },
    { t: 'persist', n: 9 },
    { t: 'out' },
    { t: 'deliver' },
    { t: 'land' },
    { t: 'release' },
  ];
}
function newLineageInstall(): Act[] {
  return [
    { t: 'lineage' },
    { t: 'connect' },
    { t: 'relay', pick: 0.99 },
    { t: 'persist', n: 9 },
    { t: 'out' },
    { t: 'deliver' },
    { t: 'land' },
    { t: 'release' },
  ];
}
function chain(n: number): Act[] {
  return Array.from({ length: n }, (): Act[] => [
    { t: 'write', path: 'p', bump: false, schemaOk: true },
    { t: 'land' },
    { t: 'release' },
  ]).flat();
}
function twoWrites(a: Path, b: Path): Act[] {
  return [
    { t: 'write', path: a, bump: false, schemaOk: true },
    { t: 'write', path: b, bump: false, schemaOk: true },
    { t: 'land' },
    { t: 'release' },
    { t: 'land' },
    { t: 'release' },
  ];
}
const WEIGHTS: [number, Draw][] = [...PLAIN, ...OPENINGS];
const TOTAL = WEIGHTS.reduce((n, [x]) => n + x, 0);

// the acts an opening drew: a dismissal is never spliced inside one, so its timing stays as written
const OPENING_ACTS = new WeakSet<Act>();
function schedule(
  rng: () => number,
  steps: number,
  crashes: boolean,
  force?: number,
): Act[] {
  const acts: Act[] = [
    { t: 'load' },
    { t: 'read' },
    { t: 'land' },
    { t: 'release' },
    { t: 'connect' },
  ];
  const at = force === undefined ? -1 : Math.floor(rng() * steps * 0.6);
  for (let i = 0; i < steps; i++) {
    if (i === at) {
      const drawn = [OPENINGS[force as number][1](rng, crashes)].flat();
      drawn.forEach((a) => OPENING_ACTS.add(a));
      acts.push(...drawn);
    }
    let x = rng() * TOTAL;
    const pick = WEIGHTS.find(([wt]) => (x -= wt) < 0) ?? WEIGHTS[0];
    const drawn = [pick[1](rng, crashes)].flat();
    if (OPENINGS.includes(pick)) drawn.forEach((a) => OPENING_ACTS.add(a));
    acts.push(...drawn);
  }
  return acts;
}

// the floors round, its own seeds and stream: an own write at a path is acknowledged by its
// echo, or by the receipts of a reconnect into the generation held (the echo lost with its connection); then maybe a
// replay cut installed (the own evidence), maybe a peer bump and a policy that forbids the clients to bump there, maybe
// a compaction; a crash; edits held before the reboot's welcome; then a short random tail. It reaches the held edit
// after a cut and after a compaction (E1) and the plain write under a policy that forbids a bump (E7)
function floorsRound(rng: () => number): Act[] {
  const path = pathOf(rng());
  const acts: Act[] = [
    { t: 'load' },
    { t: 'read' },
    { t: 'land' },
    { t: 'release' },
    ...connectAndInstall(),
    ...drain(),
    { t: 'write', path, bump: true, schemaOk: true },
    { t: 'land' },
    { t: 'release' },
  ];
  if (rng() < 0.5) acts.push(...drain());
  else
    acts.push(
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'drop' },
      ...connectAndInstall(),
      ...drain(),
    );
  if (rng() < 0.6) acts.push({ t: 'cut', policy: 'replay' }, ...drain());
  if (rng() < 0.3) acts.push({ t: 'peer', path, bump: true }, ...drain());
  if (rng() < 0.4) acts.push({ t: 'policy', path, bump: false });
  if (rng() < 0.6)
    acts.push(
      { t: 'compact', fails: false, prune: rng() < 0.5 },
      { t: 'land' },
      { t: 'release' },
    );
  acts.push(
    { t: 'crash', inflightLands: rng() < 0.5 },
    { t: 'load' },
    { t: 'read' },
    { t: 'land' },
    { t: 'release' },
  );
  for (let n = 1 + Math.floor(rng() * 2); n > 0; n--)
    acts.push(
      {
        t: 'write',
        path: rng() < 0.8 ? path : pathOf(rng()),
        bump: rng() < 0.3,
        schemaOk: true,
      },
      { t: 'land' },
      { t: 'release' },
    );
  acts.push(...connectAndInstall(), ...drain());
  acts.forEach((a) => OPENING_ACTS.add(a));
  const total = PLAIN.reduce((n, [x]) => n + x, 0);
  for (let i = 0; i < 20; i++) {
    let x = rng() * total;
    const pick = PLAIN.find(([wt]) => (x -= wt) < 0) ?? PLAIN[0];
    acts.push(...[pick[1](rng, true)].flat());
  }
  return acts;
}

// the floors round enumerated: the same shape at path p with every branch fixed in
// turn instead of drawn, and no random tail: acknowledged by the echo or by the receipts of a reconnect; a replay cut
// installed or not; a peer bump or not; a policy that forbids the clients to bump there or not; no compaction, one
// without prune, one with; a crash whose in-flight batch lands or not, that keeps the old connection open or not; a
// plain or a bumped held edit at p. 384 fixed schedules, run with a quiet application (no hook writes)
function floorsChoices(i: number): Act[] {
  const bit = (n: number) => Math.floor(i / 2 ** n) % 2 === 1;
  const compact = Math.floor(i / 2 ** 7) % 3;
  const acts: Act[] = [
    { t: 'load' },
    { t: 'read' },
    { t: 'land' },
    { t: 'release' },
    ...connectAndInstall(),
    ...drain(),
    { t: 'write', path: 'p', bump: true, schemaOk: true },
    { t: 'land' },
    { t: 'release' },
  ];
  if (!bit(0)) acts.push(...drain());
  else
    acts.push(
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'drop' },
      ...connectAndInstall(),
      ...drain(),
    );
  if (bit(1)) acts.push({ t: 'cut', policy: 'replay' }, ...drain());
  if (bit(2)) acts.push({ t: 'peer', path: 'p', bump: true }, ...drain());
  if (bit(3)) acts.push({ t: 'policy', path: 'p', bump: false });
  if (compact)
    acts.push(
      { t: 'compact', fails: false, prune: compact === 2 },
      { t: 'land' },
      { t: 'release' },
    );
  acts.push(
    { t: 'crash', inflightLands: bit(4), keepConn: bit(6) },
    { t: 'load' },
    { t: 'read' },
    { t: 'land' },
    { t: 'release' },
    { t: 'write', path: 'p', bump: bit(5), schemaOk: true },
    { t: 'land' },
    { t: 'release' },
    ...connectAndInstall(),
    ...drain(),
  );
  acts.forEach((a) => OPENING_ACTS.add(a));
  return acts;
}
const FLOORS_CHOICES = 2 ** 7 * 3;

// the conflict round: held conflicts whose verdicts arrive in another order than the
// writes were made in. c1@1 at q is admitted; the host forbids the clients to bump at q and c1@2 bumps there, refused
// (a gap in c1's admitted run, so a later dot is covered only while the relay knows it explicitly); c1@3 at p is
// admitted; offline, a peer write replaces it at p, the client bumps q again (refused when it is sent) and writes at p
// citing c1@3; a replay cut collects p's dots, so the next install's pre-check finds the writes at p uncovered and
// judges them in its group, before the relay refuses the bump at q. Fixed choices: the peer write bumped or not; one or
// two writes at p; the bump at q before or after them; a compaction before the reconnect or not; a crash and reboot
// before it or not; the in-flight batch landing at that crash or not. 64 fixed schedules, a quiet application
function conflictChoices(i: number): Act[] {
  const bit = (n: number) => Math.floor(i / 2 ** n) % 2 === 1;
  const settle = (): Act[] => [{ t: 'land' }, { t: 'release' }, ...drain()];
  const bumpQ: Act[] = [
    { t: 'write', path: 'q', bump: true, schemaOk: true },
    { t: 'land' },
    { t: 'release' },
  ];
  const atP: Act[] = [
    { t: 'write', path: 'p', bump: false, schemaOk: true },
    { t: 'land' },
    { t: 'release' },
  ];
  const acts: Act[] = [
    { t: 'load' },
    { t: 'read' },
    { t: 'land' },
    { t: 'release' },
    ...connectAndInstall(),
    ...drain(),
    { t: 'write', path: 'q', bump: false, schemaOk: true },
    ...settle(),
    { t: 'policy', path: 'q', bump: false },
    { t: 'write', path: 'q', bump: true, schemaOk: true },
    ...settle(),
    { t: 'write', path: 'p', bump: false, schemaOk: true },
    ...settle(),
    { t: 'drop' },
    { t: 'peer', path: 'p', bump: bit(0) },
    { t: 'persist', n: 9 },
    ...(bit(2) ? [] : bumpQ),
    ...atP,
    ...(bit(1) ? atP : []),
    ...(bit(2) ? bumpQ : []),
    { t: 'cut', policy: 'replay', drop: 'p' },
    { t: 'persist', n: 9 },
  ];
  if (bit(3))
    acts.push(
      { t: 'compact', fails: false, prune: true },
      { t: 'land' },
      { t: 'release' },
    );
  if (bit(4))
    acts.push(
      { t: 'crash', inflightLands: bit(5) },
      { t: 'load' },
      { t: 'read' },
      { t: 'land' },
      { t: 'release' },
    );
  acts.push(...connectAndInstall(), ...drain(), ...drain());
  acts.forEach((a) => OPENING_ACTS.add(a));
  return acts;
}
const CONFLICT_CHOICES = 2 ** 6;

function planOf(rng: () => number): AppPlan {
  // 64 draws once spent on report hooks that threw: still drawn, so every schedule stays as it was
  for (let i = 0; i < 64; i++) rng();
  const writes = Array.from({ length: 64 }, () =>
    rng() < 0.2 ? { path: pathOf(rng()), bump: rng() < 0.3 } : null,
  );
  return {
    writeOnStatus: (n) => (n < 64 ? writes[n] : null),
  };
}
// the application's dismissals, from a second stream so the schedule's own draws are unchanged: at
// arbitrary steps, and half the time right before a crash; never inside an opening (a dismissal submits a record,
// which would shift the batches an opening's lands are written against)
function withDismissals(acts: readonly Act[], seed: number): Act[] {
  const rng = rngOf(seed ^ 0x5bd1e995);
  const out: Act[] = [];
  for (const a of acts) {
    const x = rng();
    if (!OPENING_ACTS.has(a) && (a.t === 'crash' ? x < 0.5 : x < 0.05))
      out.push({ t: 'dismiss', pick: rng() });
    out.push(a);
  }
  return out;
}

// the host's policy on bumps, from a third stream so the schedule's and the dismissals' draws are
// unchanged: now and then it switches whether the clients may bump at a path; never inside an opening
function withPolicy(acts: readonly Act[], seed: number): Act[] {
  const rng = rngOf(seed ^ 0x27d4eb2f);
  const may = new Map<Path, boolean>();
  const out: Act[] = [];
  for (const a of acts) {
    if (!OPENING_ACTS.has(a) && rng() < 0.02) {
      const path = pathOf(rng());
      const bump = !(may.get(path) ?? true);
      may.set(path, bump);
      out.push({ t: 'policy', path, bump });
    }
    out.push(a);
  }
  return out;
}

// ---- end of the re-declared generators

// ---- the sweep's runs as plans (session-journal.model.spec.ts: `run`, lines 1783 to 1802, its act assembly; `probes`,
// lines 1852 to 1876, its seeds). Changed at one seam: the application plan's hook writes are not mapped (the model's
// status notice has no real counterpart), so both clients run under a quiet application; `planOf` is still drawn
type RunOpts = {
  steps?: number;
  crashes?: boolean;
  crashAt?: number;
  force?: number;
  shaped?: boolean;
  fixed?: Act[];
  waits?: boolean;
};
type Plan = { readonly label: string; readonly acts: readonly Act[] };
function planned(seed: number, o: RunOpts = {}): Plan {
  const rng = rngOf(seed);
  const drawn = o.fixed
    ? [...o.fixed]
    : o.shaped
      ? floorsRound(rng)
      : schedule(rng, o.steps ?? 90, o.crashes ?? true, o.force);
  if (o.crashAt !== undefined)
    drawn.splice(o.crashAt, 0, {
      t: 'crash',
      inflightLands: seed % 2 === 0,
      keepConn: seed % 3 === 0,
    });
  if (!o.fixed) planOf(rng);
  const streams = withPolicy(withDismissals(drawn, seed), seed);
  const acts = o.waits
    ? streams.flatMap((a): Act[] =>
        a.t === 'write' ? [a, { t: 'wait' }] : [a],
      )
    : streams;
  const label = `seed ${seed}${o.crashAt === undefined ? '' : ` crash at ${o.crashAt}`}${o.force === undefined ? '' : ` opening ${o.force}`}${o.shaped ? ' floors round' : ''}${o.fixed ? ' fixed' : ''}${o.waits ? ' waits' : ''}`;
  return { label, acts };
}
const SEEDS = 300;
const CRASH_SEEDS = 12;
const CRASH_STEPS = 40;
const FORCED = 30;
const FLOORS_ROUNDS = 40;
function* sweepPlans(seeds = SEEDS, crashSeeds = CRASH_SEEDS): Generator<Plan> {
  for (let s = 1; s <= seeds; s++) yield planned(s * 7919);
  for (let s = 1; s <= crashSeeds; s++)
    for (let k = 0; k <= CRASH_STEPS + 5; k++)
      yield planned(s * 104729, {
        steps: CRASH_STEPS,
        crashes: false,
        crashAt: k,
      });
  for (let s = 1; s <= FORCED; s++)
    for (let o = 0; o < OPENINGS.length; o++)
      yield planned(s * 15485863 + o, { force: o });
  for (let s = 1; s <= FLOORS_ROUNDS; s++)
    yield planned(s * 32452843, { shaped: true });
}
function* enumeratedPlans(): Generator<Plan> {
  for (let i = 0; i < FLOORS_CHOICES; i++)
    yield planned(1000003 + i, { fixed: floorsChoices(i) });
  for (let i = 0; i < CONFLICT_CHOICES; i++)
    yield planned(2000003 + i, { fixed: conflictChoices(i) });
  for (let s = 1; s <= 100; s++) yield planned(s * 7919, { waits: true });
}

function* take<T>(xs: Iterable<T>, n: number): Generator<T> {
  for (const x of xs) {
    if (n-- <= 0) return;
    yield x;
  }
}

// the order of importance: the write side alone (no cut, no eviction, no new lineage, so no seed; no crash), then
// crashes and reboots, then generations (cuts), then the model's whole sweep. The first three are the model's
// schedules with those acts taken out (a stated change at the seam, not a re-declaration)
function* filteredPlans(
  n: number,
  crashes: boolean,
  drop: readonly Act['t'][],
  base: number,
  name: string,
): Generator<Plan> {
  for (let s = 1; s <= n; s++) {
    const plan = planned(s * base, { crashes });
    yield {
      label: `${name} ${plan.label}`,
      acts: plan.acts.filter((a) => !drop.includes(a.t)),
    };
  }
}

function findPlan(plans: Iterable<Plan>, end: string): Plan {
  for (const p of plans) if (p.label.endsWith(end)) return p;
  throw new Error(`no plan ${end}`);
}

type Tally = {
  runs: number;
  dropped: number;
  presses: number;
  compactions: number;
  clearsAfterEnd: number;
  seamed: number;
  whole: number;
  bare: number;
  citesOnly: number;
  cut: Map<string, number>;
  differ: Map<string, { count: number; first: string }>;
  differing: string[];
  reach: Map<string, number>;
  // every run, whatever its outcome: the real journal's closes, and each claim it issued inside one
  closes: number;
  handedAtClose: Map<string, number>;
};
const tally = (): Tally => ({
  closes: 0,
  handedAtClose: new Map(),
  runs: 0,
  dropped: 0,
  presses: 0,
  compactions: 0,
  clearsAfterEnd: 0,
  seamed: 0,
  whole: 0,
  bare: 0,
  citesOnly: 0,
  cut: new Map(),
  differ: new Map(),
  differing: [],
  reach: new Map(),
});
const signature = (o: Extract<Outcome, { kind: 'differ' }>): string => {
  const strip = (x: string) =>
    x
      .slice(180, 260)
      .replace(/[0-9]+/g, '#')
      .replace(/"t#+"/g, '"t"');
  return `${o.citesOnly ? 'CITES AS WRITTEN ONLY ' : ''}${o.key} | model ${strip(o.model)} | real ${strip(o.real)}`;
};
async function sweep(plans: Iterable<Plan>, t: Tally): Promise<void> {
  await sweepOnly(plans, t);
  console.log(`SWEEP REPORT\n${report(t)}`);
  // the console of a passing test is not shown; the process's own output is
  (
    globalThis as { process?: { stdout?: { write(s: string): void } } }
  ).process?.stdout?.write(`SWEEP REPORT\n${report(t)}\n`);
  if (REPORT) expect(`SWEEP REPORT\n${report(t)}`).toBe('');
}
async function sweepOnly(plans: Iterable<Plan>, t: Tally): Promise<void> {
  for (const plan of plans) {
    t.runs++;
    const out = await play(plan.acts, t);
    if (out.kind === 'whole' && !out.cites) t.whole++;
    else if (out.kind === 'whole') t.bare++;
    else if (out.kind === 'cut')
      t.cut.set(
        out.why.replace(/[0-9a-f-]{20,}|[0-9]+/g, '#'),
        (t.cut.get(out.why.replace(/[0-9a-f-]{20,}|[0-9]+/g, '#')) ?? 0) + 1,
      );
    else {
      t.differing.push(plan.label);
      if (out.citesOnly) t.citesOnly++;
      const k = signature(out);
      const had = t.differ.get(k);
      if (had) {
        had.count++;
        had.first += `\n  also: ${plan.label}, step ${out.step}`;
      } else
        t.differ.set(k, {
          count: 1,
          first: `${plan.label}, step ${out.step} (${out.act}): ${out.key}\n  MODEL ${out.model}\n  REAL  ${out.real}`,
        });
    }
  }
}
const report = (t: Tally): string =>
  [
    `reach (runs compared whole): ${[...t.reach].map(([k, n]) => `${k} ${n}`).join('; ')}`,
    `runs ${t.runs}, compared whole ${t.whole}, whole with cites that differ as written (same meaning at the relay) ${t.bare}, held plain edits dropped ${t.dropped}, presses before a boot's first install dropped ${t.presses}, failing compactions dropped ${t.compactions}, clears after a storage ending dropped ${t.clearsAfterEnd}, stored writes of a lost seed's window compared without epoch and cites ${t.seamed}, cut ${[...t.cut.values()].reduce((a, b) => a + b, 0)}, differ ${[...t.differ.values()].reduce((a, b) => a + b.count, 0)} (of which only the cites as written ${t.citesOnly})`,
    `the real journal closed ${t.closes} times; claims issued inside a close: ${[...t.handedAtClose].map(([k, n]) => `${k} ${n}`).join(', ') || 'none'}`,
    ...[...t.cut].map(([k, n]) => `CUT ${n}: ${k}`),
    ...[...t.differ].map(
      ([k, v]) => `DIFFER ${v.count}: ${k}\n  first: ${v.first}`,
    ),
  ].join('\n');

// runs of the faithful sweep that differ, by label, with the comparison that differs
const OPEN_DIFFERENCES: [string, string, string][] = [
  [
    'one stored batch holds a group with held conflicts and then a group with refusals: the real waiters pending are rejected `conflict` at the first group, the model reads the batch whole and rejects them `refused`',
    'seed 170344509 opening 16',
    'waiters',
  ],
];

const put = (path: Path, bump = false): Act[] => [
  { t: 'write', path, bump, schemaOk: true },
  { t: 'land' },
  { t: 'release' },
];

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

  it.skipIf(OFF)(
    "the write side: the model's schedules without cuts, evictions, new lineages or crashes",
    async () => {
      const t = tally();
      await sweep(
        filteredPlans(
          300,
          false,
          ['cut', 'evict', 'lineage'],
          7919,
          'write side',
        ),
        t,
      );
      expect(t.differ.size, report(t)).toBe(0);
    },
    1800000,
  );

  it.skipIf(OFF)(
    "crashes and reboots: the model's schedules without cuts, evictions or new lineages",
    async () => {
      const t = tally();
      await sweep(
        filteredPlans(
          300,
          true,
          ['cut', 'evict', 'lineage'],
          104723,
          'crashes',
        ),
        t,
      );
      expect(t.differ.size, report(t)).toBe(0);
    },
    1800000,
  );

  it.skipIf(OFF)(
    "generations: the model's schedules with cuts, without evictions or new lineages",
    async () => {
      const t = tally();
      await sweep(
        filteredPlans(300, true, ['evict', 'lineage'], 15485867, 'generations'),
        t,
      );
      expect(t.differ.size, report(t)).toBe(0);
    },
    1800000,
  );

  it.skipIf(OFF)(
    "the model's faithful sweep, whole",
    async () => {
      const t = tally();
      await sweep(sweepPlans(), t);
      for (const x of [
        'a crash with a pending write',
        'an install of another generation',
        'a seed admitted',
        'a seed lost',
        'a refusal',
        'a conflict answered',
        'an unstored entry dismissed',
        'a held edit',
      ])
        expect(t.reach.get(x) ?? 0, `${x}\n${report(t)}`).toBeGreaterThan(0);
      // the open differences below, and no other
      expect([...t.differing].sort(), report(t)).toEqual(
        OPEN_DIFFERENCES.map(([, label]) => label).sort(),
      );
    },
    3600000,
  );

  it.skipIf(OFF)(
    'the enumerated rounds: the floors round, the conflict round, the waited seeds',
    async () => {
      const t = tally();
      await sweep(enumeratedPlans(), t);
      expect(t.differ.size, report(t)).toBe(0);
    },
    3600000,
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
