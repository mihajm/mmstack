import { TestBed } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  APPEND,
  SWorld,
  THROWN,
  appChoice,
  finalLoad,
  hash01,
  rngOf,
  scfgOf,
  type Act,
  type Answer,
  type Call,
  type CbKind,
  type Mode,
  type RunOpts,
  type SCfg,
  type SEv,
  type Shell,
  type ShellMutant,
} from './testing/shell-model';
import {
  RealWorld,
  emptyView,
  fmtArgs,
  fmtSeen,
  fmtSeenCb,
  type Plan,
  type View,
} from './testing/shell-transcription-world';

/**
 * TRANSCRIPTION: the shell model's schedules, played against the real shell. A schedule runs under the
 * model's world (`testing/shell-model.ts`); its event log is then played, step by step, on real `meshSync`
 * instances (`testing/shell-transcription-world.ts`): the same tabs and shells, the same lock manager
 * steps, the same store landings and answers, the same application acts at the same callbacks. After each
 * step (microtasks drained) both sides are compared on what an observer outside the shell sees: what the
 * lock manager sees of each tab (its requests, their judgments and hearings, each letting go and freeing),
 * each claim's place against its tab's letting go, the store calls issued and how each claim landed, the callbacks delivered with what the
 * application read inside each, how each promise settled, how many throws were reported, and what each
 * shell shows at the end of the step; at the end of the run, what a fresh load of the store holds. A run
 * stops at its first difference.
 *
 * SEAMS (each with what it loses):
 *  - granularity: the real journal issues its next call in the microtasks of the record or answer before
 *    it, and the real boot starts the session in the microtasks of the load's answer. The model's driver
 *    is a re-declared `runShells` that takes a pending tick of the stored journal and a pending start at
 *    once, as steps of their own compared together with the step before; the stored world is unsplit.
 *    Lost: an ending, a write or a clear between an answer and the next call, or between the load and the
 *    start; so an ending hands a write over only where the write and the ending meet in one step (a
 *    callback that writes, then one that ends; the pins of what an ending hands over). An ending between the load's answer and the first record is reached by neither side: the
 *    model hands the first record inside the load's settlement and the real opens the journal right after
 *    its await, with only waiters settled between, no callback and no step.
 *  - each step's microtasks are drained 48 rounds (48 and 1000 give the same tallies; 16 did not).
 *  - the lock manager: the adapter's own, in manual steps, with the moments of `testing/fake-locks.ts` in
 *    its manual mode (judged in the order made, heard when the schedule says, a letting go when the
 *    callback's promise settles, freed later with the queue judged then, the settlement heard later
 *    still) and a tab's death, which the fake does not offer (the holder freed at once, the tab's unjudged
 *    and queued requests and unheard hearings dropped). One manager object per tab, as `navigator.locks`
 *    while the adapter acts in that tab; one outbox key for every shell, so that the shells of a tab
 *    share the real broker. The model's 'lock' step plays a judgment, its hearing of a request plays that
 *    request's hearing, its freeing plays the freeing. Compared: the conversation of each tab with the
 *    manager, a request named by its place among its tab's requests, so the two brokers' requests
 *    correspond one to one, in order, per tab. Not compared: the conversation of a shell with its broker
 *    (asks, local answers, a grant given back), which is the page's own; its effects are.
 *  - a claim against the letting go: per tab, every claim of the model's that a shell of the tab issues,
 *    and the tab's broker letting go, in order. The real broker's letting go is seen where its state
 *    turns 'returning', read at each claim and at the step's end. Lost: an order between two claims and
 *    a letting go that the real broker undoes and redoes inside one step (no step can).
 *  - an observer begins at the end of a shell's construction: what changed inside it (the broker's own
 *    "not available", 'waiting') is heard then.
 *  - the application acts inside the shell's step only at the callbacks the real surface calls
 *    synchronously: the eject callback, the transport factory, a transport's `send`. Its status and health
 *    are signals: an act at a status or health change (a close, a clear, a write, a new shell) is played as
 *    a step of its own after the step that told it, its follow-ups first; a throw there stays in the step.
 *    Lost: the model's application acting inside a status or health notification, in the shell's step
 *    (a close at 'waiting' before the queued request, at 'connecting' before the old slot's delete, at a
 *    health change before the send); no real application can.
 *  - the driver ejects a shell (or makes it outdated) only while the model counts it connected: the relay
 *    ejects a client on its connection. Lost: the model's eject of a session with no connection. The
 *    model's size trigger is off (the real journal compacts after 32 batches, its snapshot claims answered
 *    as the store decides). Lost: the model's compaction paths.
 *  - tabs in one realm: every shell has a store object of its own over the one stored journal and the
 *    old slot, so the adapter knows which shell called; the lock manager object tells the tabs apart.
 *    Nothing is lost.
 *  - the session's own batches: the real session records the welcome's install and every room ack in
 *    batches the model has none of. A claim of the log whose new batch carries no app write, no first
 *    record and no clear, and every claim of the snapshot, is answered at once as the store decides.
 *    Lost: such a call slow, refused or unknown; the ranks are not compared (what a rank decides, stored
 *    or refused, is compared at the landing of each claim of the model's). A run is cut where such a batch
 *    is refused (another instance holds its rank: the real ends 'moved' one batch before the model's next
 *    write would), or where it took the rank of a late claim of an ended shell that the model stores.
 *  - the session's own groups in health: they queue in the journal behind a claim of the model's and are
 *    counted in `storing`. For a shell with a claim of the model's out at the step's start or issued in
 *    it, a real health value matches the model's when its `storing` is at least the model's (told and
 *    read at the step's end). Lost: the exact count while such a claim is out.
 *  - health is compared as a subsequence: every change the model tells is told, in order; the real also
 *    tells the session's own groups (the welcome's install, the room's acks). No tighter rule of this kind
 *    holds (neither equal sequences nor equal last values).
 *  - the room: the real `acked()` and `whenAcked()` also wait for the room's echo of every own write (and
 *    of what the stored journal held unanswered at the load); the model has no room. The adapter notes
 *    the records written through a shell and those its connection brought back. A model `acked()` true
 *    against a real false at a step's end is not compared while the shell owes an echo; a `whenAcked()`
 *    the model resolves in a step in which the shell owed one is not compared, nor the real's later
 *    outcome of it. The other direction (real true, model false) is compared. The same holds for a shell
 *    that ended while groups of the session's own were in its journal (the room's acknowledgements, not
 *    yet stored): the model reads `acked()` true there, so no group of the application's was out. Lost:
 *    both on paths where the room has not acknowledged a write, or its acknowledgement was not stored.
 *  - the wire: the real relay in process; a model eject or outdated ending is a frame pushed on the
 *    shell's connection (a run is cut when the model ejects a shell the real side holds no connection
 *    for: the model counts a session connected after a clear begun inside its transport factory, which
 *    the real does not take up, and after a drop while clearing), a drop closes the connection, a
 *    reconnect runs the fake timers to the named shell's factory (a run is cut when another shell's
 *    reconnect timer fires with it). The timers' jitter (`Math.random`) is drawn from the run's seed, so
 *    which of two timers set at one fake time fires first is the seed's, never the machine's. Lost: the
 *    other order of those timers for that seed. Frames other than an app write are
 *    not the model's sends; a write's frame is the model's send when it was not sent before and its batch
 *    was answered STORED in that step (over a memory journal: written while this connection was open or
 *    being opened, or held for the first one); else it is the session's resend after a welcome.
 *  - status and health listeners: the adapter's listeners hear the shell's change counter: a status
 *    listener is told when the status or its reason differ from what it was last told, the health
 *    listener when `storing` or `outboxUnreadable` differ, until the status shows an ending. A model
 *    status notification equal to the one last told to that listener is dropped (a signal that does not
 *    change tells nothing). A throw there is reported by the adapter, as the framework running an observer
 *    would. Lost: what an asynchronous observer (an effect) would coalesce.
 *  - promises settle a microtask after their cause: their order among themselves is compared, not their
 *    place among the callbacks.
 *  - the final load: the records after the last clear in the stored log, a first record named by its
 *    shell; not compared when the real store holds a snapshot.
 *  - the model's shells and the real side's callbacks run in one order only within one category: the
 *    order across categories inside a step is not compared.
 *  - two live shells of one client (no lock): the relay displaces the earlier connection; cut there.
 *  - a write after close(): the real handle is frozen and keeps `acked()`; the model counts the write.
 *    For such a shell `acked()` and its `whenAcked()` outcomes are not compared.
 *  - `storing` at the end of a step, for a shell with a claim of the model's out: the session's own groups
 *    queue behind it, so the real may show more; not compared when it does.
 *  - the room exists before the run (a client of its own seeds it), so no shell mints the seed of an empty
 *    room, which would carry its held writes instead of sending them.
 *  - the model's KNOWN DIFFERENCE (an ephemeral shell closed in the step that issued its memory load) does
 *    not show: with no stored journal the real boot answers from the memory journal too.
 *
 * Each sweep asserts that no run differs (a run excused only by name, in the list above the sweeps);
 * its message names the differing runs. In a fifth of each sweep's seeds the driver also draws a write and
 * an ending of one shell in one step (plain writes weighted down there), so that some runs hand a write
 * over; the tally counts them.
 *
 * TS4_TALLY prints each sweep's tally (and turns the sweeps red), TS4_SWEEP and TS4_SEEDS limit a run,
 * TS4_DEBUG=<sweep>:<seed>[:all] prints one run's differing (or cut) step on both sides; TS4_EJECT_ANY
 * and TS4_TRIGGER lift the driver's restrictions, for a count; TS4_MUTANT=<mutant> plays the schedules of
 * that mutant of the model, a control that the comparison fails; TS4_VERDICTS=<file> appends every run's
 * verdict to that file.
 */

// ---- the model's driver: `runShells` re-declared, a pending tick and start taken at once

type Driven = { readonly w: SWorld; readonly forced: Set<number> };

function follow(w: SWorld, forced: Set<number>) {
  for (let k = 0; k < 100; k++) {
    const j = w.durable.journals.find((x) => x.tickPending && !x.crashed);
    if (j) {
      w.step(`tick ${j.id}`, () => w.durable.tick(j));
      forced.add(w.stepN);
      continue;
    }
    const s = w.shells.find((x) => x.startPending && !x.dead);
    if (s) {
      w.step(`start ${s.id}`, () => s.startStep());
      forced.add(w.stepN);
      continue;
    }
    return;
  }
}

type Opt = readonly [number, string, () => void];

const ENV = (
  globalThis as { process?: { env: Record<string, string | undefined> } }
).process?.env;
/** The relay ejects a client on its connection: the driver ejects a shell (or makes it outdated) only while it is connected. */
const RELAY_EJECTS_CONNECTED = !ENV?.['TS4_EJECT_ANY'];
/** The real journal compacts after 32 batches and its snapshot claims are not the model's: the model's size trigger is off. */
const NO_TRIGGER = !ENV?.['TS4_TRIGGER'];

/** A control: the sweeps' schedules run under this mutant of the model, so that the comparison is seen to fail where the model's shell is wrong. */
const MUTANT = (ENV?.['TS4_MUTANT'] ?? 'none') as ShellMutant;

/** A file each sweep appends its per-run verdicts to (seed, then whole, cut with its rule, or differ with its step). */
const VERDICTS = ENV?.['TS4_VERDICTS'];

/** Callbacks the real shell offers as signals, not as listeners: an act there is the application's, in a later task. */
const LISTENED: ReadonlySet<CbKind> = new Set(['status', 'health']);

/** The weight of a write and an ending of the same shell in one step (the write's turn, so the ending's close hands the write over), for a shell over the stored journal with no call in the store's hands (else nothing is handed over); a fifth of each sweep's seeds draw it, with plain writes weighted 1 instead of 4 there, so that the store's answers catch up and a shell is found with nothing out. */
const HAND_W = 4;
const handsOver = (seed: number) => seed % 5 === 0;

function drive(cfg: SCfg, seed: number, o: RunOpts = {}, hand = 0): Driven {
  const w = new SWorld(cfg);
  w.durable.split = false;
  const forced = new Set<number>();
  const r = rngOf(seed);
  const choose = appChoice(seed, o);
  const maxShells = o.maxShells ?? 8;
  w.cap = maxShells;
  const holderOf = (s: Shell) => {
    const h = w.brokers.get(s.tab)?.holder?.s;
    return h && h !== s && !h.dead ? h : null;
  };
  const atWaiting = (
    n: number,
    kind: CbKind,
    s: Shell,
    args?: readonly unknown[],
  ) =>
    kind === 'status' &&
    args?.[1] === 'waiting' &&
    hash01(seed ^ 0x2f1b7c4d, n) < (o.holderCloseW ?? 0) &&
    holderOf(s) !== null;
  type Later = {
    s: Shell;
    act: Act;
    n: number;
    kind: CbKind;
    args: readonly unknown[];
  };
  const later: Later[] = [];
  w.adv = (n, kind, s, args) => {
    const a = atWaiting(n, kind, s, args) ? 'close' : choose(n, kind);
    const act = a === 'shell' && w.shells.length >= maxShells ? 'return' : a;
    if (LISTENED.has(kind) && act !== 'return' && act !== 'throw') {
      later.push({ s, act, n, kind, args: args ?? [] });
      return 'return';
    }
    return act;
  };
  const other = o.other ?? 0;
  w.aim = (n, s, kind, args) => {
    if (atWaiting(n, kind, s, args)) return [holderOf(s) as Shell];
    if (hash01(seed ^ 0x51ed270b, n) >= other) return [s];
    const tab = w.shells.filter((x) => x.tab === s.tab && !x.dead);
    const rest = tab.filter((x) => x !== s);
    if (!rest.length) return [s];
    const i = Math.floor(hash01(seed ^ 0x7f4a7c15, n) * (rest.length + 1));
    return i < rest.length ? [rest[i]] : tab;
  };
  const after = () => {
    follow(w, forced);
    for (let k = 0; k < 100 && later.length; k++) {
      const { s, act, n, kind, args } = later.shift() as Later;
      if (s.dead) continue;
      if (act === 'shell') {
        if (w.shells.length >= maxShells || w.deadTabs.has(s.tab)) continue;
        w.step(
          `mk ${s.tab} ${s.mode} (heard)`,
          () => void w.mkShell(s.tab, s.mode),
        );
      } else {
        const to = w.aim(n, s, kind, args).filter((x) => x && !x.dead);
        if (!to.length) continue;
        w.step(`${act} ${to.map((x) => x.id).join(',')} (heard)`, () => {
          for (const t of to) w.appCall(t, act as 'close' | 'clear' | 'write');
        });
      }
      follow(w, forced);
    }
  };
  if (o.anyThrown)
    w.thrownAs = (n) =>
      THROWN[Math.floor(hash01(seed ^ 0x2545f491, n) * THROWN.length)];
  const rf = o.reporterFails ?? 0;
  if (rf > 0) w.reporterFails = (n) => hash01(seed ^ 0x68e31da4, n) < rf;
  const modes = o.modes ?? ['queue'];
  for (let t = 0; t < (o.tabs ?? 2); t++) w.tab();
  const fated = new Set<number>();
  const fate = (c: Call) => {
    if (fated.has(c.id)) return;
    fated.add(c.id);
    if (c.kind !== 'get' && r() < (o.silent ?? 0)) c.silent = true;
  };
  const delFated = new Set<number>();
  const opts = (main: boolean): Opt[] => {
    const out: Opt[] = [];
    const add = (wt: number, what: string, fn: () => void) =>
      out.push([wt, what, fn]);
    const ejects = (s: Shell) => s.connected || !RELAY_EJECTS_CONNECTED;
    if (main)
      for (const t of w.tabs) {
        if (w.deadTabs.has(t)) continue;
        const mine = w.shells.filter((s) => s.tab === t && !s.dead);
        if (
          mine.every((s) => s.ended) &&
          w.shells.length < maxShells &&
          !(o.oneShellPerTab && mine.length > 0)
        ) {
          const mode = modes[Math.floor(r() * modes.length)];
          add(
            mine.length ? 2 : 6,
            `mk ${t} ${mode}`,
            () => void w.mkShell(t, mode),
          );
        } else if ((o.besideW ?? 0) > 0 && w.shells.length < maxShells) {
          const mode = modes[Math.floor(r() * modes.length)];
          add(o.besideW ?? 0, `mk ${t} ${mode}`, () => void w.mkShell(t, mode));
        }
        if (mine.length && r() < (o.kill ?? 0.02))
          add(1, `kill ${t}`, () => w.kill(t));
      }
    for (const s of w.shells) {
      if (s.dead || !main) continue;
      const call = (wt: number, what: Parameters<SWorld['appCall']>[1]) =>
        add(
          wt,
          `${what} ${s.id}`,
          () =>
            void w.appCall(
              s,
              what,
              'schedule',
              what === 'eject' ? 'kicked' : null,
            ),
        );
      if (!s.ended) {
        call(hand > 0 ? 1 : 4, 'write');
        call(o.closeW ?? 0.6, 'close');
        call(0.4, 'clear');
        if ((o.askerCloseW ?? 0) > 0 && w.brokers.get(s.tab)?.probeFor?.s === s)
          call(o.askerCloseW ?? 0, 'close');
        if ((o.waitingCloseW ?? 0) > 0 && s.status === 'waiting')
          call(o.waitingCloseW ?? 0, 'close');
        if ((o.clearOut ?? 0) > 0 && s.started && !s.clearing && s.callsOut())
          call(o.clearOut ?? 0, 'clear');
        call(0.8, 'whenAcked');
        if (s.started) {
          if (ejects(s)) {
            call(o.ejectW ?? 0.4, 'eject');
            if ((o.clearingEject ?? 0) > 0 && s.clearing)
              call(o.clearingEject ?? 0, 'eject');
            if ((o.ejectOut ?? 0) > 0 && s.callsOut())
              call(o.ejectOut ?? 0, 'eject');
            call(0.25, 'outdated');
          }
          call(0.5, 'drop');
          if (!s.connected) call(1, 'connect');
          if (hand > 0 && !s.memory && !s.callsOut()) {
            const ends: ('close' | 'eject' | 'outdated')[] = ejects(s)
              ? ['close', 'eject', 'outdated']
              : ['close'];
            const end =
              ends[
                Math.floor(hash01(seed ^ 0x1b873593, w.stepN) * ends.length)
              ];
            add(hand, `write, ${end} ${s.id}`, () => {
              w.appCall(s, 'write');
              w.appCall(s, end, 'schedule', end === 'eject' ? 'kicked' : null);
            });
          }
        }
      } else {
        call(0.6, 'clear');
        call(0.3, 'whenAcked');
        call(0.3, 'write');
        call(o.endedCloseW ?? 0.2, 'close');
        if ((o.closePending ?? 0) > 0 && s.clearPending())
          call(o.closePending ?? 0, 'close');
        if ((o.clearBesideOut ?? 0) > 0 && s.callsOut() && !s.clearPending())
          call(o.clearBesideOut ?? 0, 'clear');
        if ((o.clearAgain ?? 0) > 0 && s.clearedAfter())
          call(o.clearAgain ?? 0, 'clear');
      }
    }
    if (w.locks?.due()) add(o.lockW ?? 4, 'lock', () => w.locks?.step());
    if (w.locks?.freeDue()) add(o.lockW ?? 4, 'free', () => w.locks?.free());
    for (const h of w.locks?.hearings ?? [])
      add(o.hearW ?? 3, `hear ${h.what} ${h.r.req}`, () => w.locks?.hear(h));
    for (const d of w.dels) {
      if (d.answered || d.shell.dead) continue;
      if (!delFated.has(d.id)) {
        delFated.add(d.id);
        if (r() < (o.delSilent ?? 0)) d.silent = true;
      }
      if (d.silent) continue;
      add(3, `del ${d.id}`, () => w.answerDel(d, true));
      add(0.3, `del fail ${d.id}`, () => w.answerDel(d, false));
    }
    const D = w.durable;
    for (const c of D.calls) {
      fate(c);
      const by = w.ownerOf(0, c.inst);
      const own = by?.j?.id === c.inst;
      const f =
        main && by?.ended
          ? own
            ? (o.lateOwn ?? o.late ?? 1)
            : (o.late ?? 1)
          : 1;
      if (c.kind === 'get') {
        if (c.answered) continue;
        add(f * (main ? (o.read ?? 3) : 3), `read ${c.id}`, () => {
          if (cfg.orderly) w.landEnded(c.inst);
          D.read(c);
        });
        if (main && (o.readFail ?? 0) > 0)
          add(3 * (o.readFail ?? 0), `read fail ${c.id}`, () =>
            D.failRead(c, 'io-read' + c.id),
          );
        continue;
      }
      const wl = f * (main ? (o.land ?? 2.5) : 2.5);
      const wa = f * (main ? (o.answer ?? 2.5) : 2.5);
      if (!c.landed && !c.dropped) add(wl, `land ${c.id}`, () => D.land(c));
      if (!c.answered && !c.silent) {
        if (c.landed)
          add(wa, `answer ${c.id}`, () => D.answer(c, c.landed as Answer));
        if (main && (o.unknown ?? 0) > 0)
          add(4 * (o.unknown ?? 0), `unknown ${c.id}`, () =>
            D.answer(c, 'unknown'),
          );
        if (!c.landed && !main)
          add(0.5, `unknown ${c.id}`, () => D.answer(c, 'unknown'));
      }
    }
    return out;
  };
  const pick = (os: Opt[]) => {
    const total = os.reduce((a, x) => a + x[0], 0);
    let x = r() * total;
    for (const op of os) {
      x -= op[0];
      if (x <= 0) return op;
    }
    return os[os.length - 1];
  };
  const steps = o.steps ?? 80;
  for (let i = 0; i < steps; i++) {
    if (o.killAt === i) {
      const victim = [...w.shells].reverse().find((s) => !s.dead && !s.ended);
      if (victim) {
        w.step(`kill ${victim.tab}`, () => w.kill(victim.tab));
        after();
        continue;
      }
    }
    const os = opts(true);
    if (!os.length) break;
    const [, what, fn] = pick(os);
    w.step(what, fn);
    after();
  }
  for (let i = 0; i < 3000; i++) {
    const os = opts(false);
    if (!os.length) break;
    const [, what, fn] = pick(os);
    w.step(what, fn);
    after();
  }
  finalLoad(w);
  return { w, forced };
}

// ---- the model's log, read in the comparison's vocabulary

type Group = {
  readonly from: number;
  readonly to: number;
  readonly what: string;
};

function groupsOf(d: Driven): Group[] {
  const starts: { at: number; n: number; what: string }[] = [];
  d.w.log.forEach((e, i) => {
    if (e.k === 'step') starts.push({ at: i, n: e.n, what: e.what });
  });
  const out: Group[] = [];
  starts.forEach((s, k) => {
    const end = k + 1 < starts.length ? starts[k + 1].at : d.w.log.length;
    if (d.forced.has(s.n) && out.length) {
      const last = out[out.length - 1];
      out[out.length - 1] = { ...last, to: end };
    } else out.push({ from: s.at, to: end, what: s.what });
  });
  return out.filter((g) => g.what !== 'final load');
}

type Owners = Map<string, string>;
const ownersOf = (log: readonly SEv[]): Owners => {
  const m: Owners = new Map();
  for (const e of log) if (e.k === 'jopen') m.set(e.w + ':' + e.inst, e.shell);
  return m;
};
const keyName = (k: string) => (k === 'j:log' ? 'log' : 'snap');

/** Each request of the model's manager by its tab and its place among that tab's requests (from 1), as the real manager numbers them. */
type Reqs = Map<number, string>;
const reqsOf = (log: readonly SEv[]): Reqs => {
  const per = new Map<string, number>();
  const m: Reqs = new Map();
  for (const e of log)
    if (e.k === 'mreq') {
      const k = (per.get(e.tab) ?? 0) + 1;
      per.set(e.tab, k);
      m.set(e.req, `${e.tab} #${k}`);
    }
  return m;
};
const tabsOf = (log: readonly SEv[]): Map<string, string> => {
  const m = new Map<string, string>();
  for (const e of log) if (e.k === 'mk') m.set(e.shell, e.tab);
  return m;
};

function modelView(
  log: readonly SEv[],
  g: Group,
  own: Owners,
  reqs: Reqs,
  tabOf: Map<string, string>,
): View {
  const v = emptyView();
  const lk = (req: number, what: string) => {
    const [tab, k] = (reqs.get(req) ?? `? #${req}`).split(' ');
    v.locks.push(`${tab} ${what} ${k}`);
  };
  const lastStep = (() => {
    for (let i = g.to - 1; i >= g.from; i--) if (log[i].k === 'step') return i;
    return g.from;
  })();
  for (let i = g.from; i < g.to; i++) {
    const e = log[i];
    switch (e.k) {
      case 'mreq':
        lk(e.req, e.ifAvailable ? 'req if' : 'req');
        break;
      case 'mgrant':
      case 'mnot':
      case 'mqueue':
        lk(e.req, e.k.slice(1));
        break;
      case 'mhear':
        lk(e.req, `hear ${e.what}`);
        break;
      case 'mrel':
        lk(e.req, e.death ? 'letgo death' : 'letgo');
        if (!e.death) v.order.push(`${e.tab} rel`);
        break;
      case 'mfree':
        lk(e.req, e.death ? 'free death' : 'free');
        break;
      case 'mcancel':
        lk(e.req, e.death ? 'cancel death' : 'cancel');
        break;
      case 'del':
        if (e.phase === 'issue') v.calls.push(`${e.shell} del`);
        break;
      case 'j':
        if (e.w !== 0) break;
        if (e.e.k === 'issue') {
          const sh = own.get('0:' + e.e.inst);
          v.calls.push(`${sh} ${e.e.kind} ${keyName(e.e.key)}`);
          if (e.e.kind === 'claim' && e.e.key === 'j:log' && sh)
            v.order.push(`${tabOf.get(sh)} claim ${sh}`);
        } else if (e.e.k === 'land')
          v.calls.push(`${own.get('0:' + e.e.inst)} land ${e.e.result}`);
        break;
      case 'cb': {
        const seen = log[i + 1];
        const s = seen && seen.k === 'seen' ? fmtSeenCb(seen) : '?';
        const head = `${e.shell} ${e.kind} ${fmtArgs(e.kind, e.args)}`;
        if (e.kind === 'health') v.health.push(head);
        else if (e.kind === 'status') v.status.push(head);
        else v.cbs.push(`${head} | ${s}`);
        break;
      }
      case 'psettle':
        v.settles.push(`${e.id} ${e.ok ? 'ok' : e.reason}`);
        break;
      case 'report':
        v.reports++;
        break;
      case 'probe':
        if (i > lastStep) v.probes.push(`${e.shell} ${fmtSeen({ ...e })}`);
        break;
    }
  }
  return v;
}

function plansOf(log: readonly SEv[], g: Group): Plan[] {
  const out: Plan[] = [];
  for (let i = g.from; i < g.to; i++) {
    const e = log[i];
    if (e.k !== 'cb') continue;
    const at = (p: (x: SEv) => boolean) => log.slice(i, g.to).find(p);
    const act = at((x) => x.k === 'act' && x.n === e.n);
    const thrown = at((x) => x.k === 'thrown' && x.n === e.n);
    const calls = log
      .slice(i, g.to)
      .filter(
        (x): x is Extract<SEv, { k: 'call' }> =>
          x.k === 'call' && x.via === e.n,
      );
    const mk = at((x) => x.k === 'mk' && x.via === e.n) as
      | Extract<SEv, { k: 'mk' }>
      | undefined;
    out.push({
      head: `${e.shell} ${e.kind} ${fmtArgs(e.kind as CbKind, e.args)}`,
      act: act && act.k === 'act' ? act.act : 'return',
      thrown: thrown && thrown.k === 'thrown' ? thrown.what : null,
      reporterFails: log
        .slice(i, g.to)
        .some((x) => x.k === 'reportFail' && x.n === e.n),
      targets: calls.map((c) => ({
        shell: c.shell,
        id: c.id,
        records: c.records,
      })),
      shell: mk ? { id: mk.shell, tab: mk.tab, mode: mk.mode } : null,
    });
  }
  return out;
}

/** The model's first record of each shell, by its number. */
function firstRecords(log: readonly SEv[], own: Owners): Map<number, string> {
  const writes = new Set<number>();
  for (const e of log)
    if (e.k === 'call' && e.what === 'write')
      for (const r of e.records) writes.add(r);
  const out = new Map<number, string>();
  for (const e of log)
    if (e.k === 'j' && e.w === 0 && e.e.k === 'record')
      for (const r of e.e.records)
        if (!writes.has(r)) out.set(r, own.get('0:' + e.e.inst) ?? '?');
  return out;
}

// ---- the comparison

type Outcome =
  | { readonly kind: 'whole'; readonly steps: number }
  | { readonly kind: 'cut'; readonly rule: string; readonly step: number }
  | {
      readonly kind: 'differ';
      readonly step: number;
      readonly what: string;
      readonly key: string;
      readonly model: unknown;
      readonly real: unknown;
      readonly notes?: string[];
      readonly dump?: string[];
    };

/** Every health change the model tells is told by the real side, in order (matched by `fits`); the real side may tell more. */
const subsequence = (
  a: readonly string[],
  b: readonly string[],
  fits: (m: string, r: string) => boolean,
) => {
  let j = 0;
  for (const x of b) if (j < a.length && fits(a[j], x)) j++;
  return j === a.length;
};

/** Rounds of microtasks that settle every step of these runs (48 and 1000 give the same tallies; 16 did not). */
const SETTLE = 48;
async function drain(rounds = SETTLE) {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
    TestBed.tick();
  }
}

const KEYS = [
  'locks',
  'calls',
  'cbs',
  'status',
  'settles',
  'reports',
  'probes',
  'order',
] as const;
/** Each shell's events in their order; the order across shells inside a step is not compared. */
const byShell = (v: unknown): unknown =>
  Array.isArray(v)
    ? [...(v as string[])]
        .map((x, i) => [x.split(' ')[0], i, x] as const)
        .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1]))
        .map((x) => x[2])
    : v;
const collapse = (xs: readonly string[]) =>
  xs.filter((x, i) => i === 0 || xs[i - 1] !== x);

/** Whether the shell's application began a clear inside one of its transport factory calls before `at`. */
const clearedInFactory = (log: readonly SEv[], shell: string, at: number) =>
  log
    .slice(0, at)
    .some(
      (x) =>
        x.k === 'call' &&
        x.shell === shell &&
        x.what === 'clear' &&
        typeof x.via === 'number' &&
        log.some(
          (y) =>
            y.k === 'cb' &&
            y.n === x.via &&
            y.shell === shell &&
            y.kind === 'transport',
        ),
    );

/** The real shell's only random draw that orders anything is its timers' jitter: drawn from the run's seed. */
let jitter = rngOf(1);

async function transcribe(d: Driven, seed = 0): Promise<Outcome> {
  jitter = rngOf((seed ^ 0x9e3779b9) >>> 0);
  const log = d.w.log;
  const own = ownersOf(log);
  const reqs = reqsOf(log);
  const tabOf = tabsOf(log);
  const real = new RealWorld(!!d.w.locks);
  lastNotes = real.notes;
  try {
    const perShell = new Map<string, number>();
    const callOf = new Map<number, { shell: string; k: number }>();
    const delOf = new Map<number, { shell: string; k: number }>();
    for (const e of log) {
      if (e.k === 'j' && e.w === 0 && e.e.k === 'issue') {
        const sh = own.get('0:' + e.e.inst);
        if (!sh) continue;
        const k = perShell.get(sh) ?? 0;
        perShell.set(sh, k + 1);
        callOf.set(e.e.call, { shell: sh, k });
      }
      if (e.k === 'del' && e.phase === 'issue') {
        const k = [...delOf.values()].filter((x) => x.shell === e.shell).length;
        delOf.set(e.call, { shell: e.shell, k });
      }
    }
    await real.openRoom(() => drain());
    const groups = groupsOf(d);
    const closedBy = new Set<string>();
    const frozen = new Set<string>();
    const promiseOf = new Map<string, string>();
    for (const e of log)
      if (e.k === 'call' && e.id) promiseOf.set(e.id, e.shell);
    const mask = (k: string, xs: unknown): unknown => {
      if (!Array.isArray(xs)) return xs;
      return (xs as string[]).map((x) => {
        const sh =
          k === 'settles' ? promiseOf.get(x.split(' ')[0]) : x.split(' ')[0];
        if (!sh || !frozen.has(sh)) return x;
        if (k === 'settles')
          return x.startsWith('W') ? x.split(' ')[0] + ' *' : x;
        if (k === 'probes') return x.replace(/ (true|false)$/, ' *');
        return x;
      });
    };
    const busy = (
      k: string,
      xs: unknown,
      other: unknown,
      isReal: boolean,
    ): unknown => {
      if (k !== 'probes' || !Array.isArray(xs) || !Array.isArray(other))
        return xs;
      return (xs as string[]).map((x) => {
        const sh = x.split(' ')[0];
        const o = (other as string[]).find((y) => y.split(' ')[0] === sh);
        const r = real.shells.find((z) => z.id === sh);
        const out = r?.calls.some((c) => c.op === 'claim' && !c.answered);
        if (!o || !out) return x;
        const mine = Number(x.split(' ')[3]);
        const theirs = Number(o.split(' ')[3]);
        const ok = isReal ? mine >= theirs : theirs >= mine;
        return ok
          ? x
              .split(' ')
              .map((p, j) => (j === 3 ? '*' : p))
              .join(' ')
          : x;
      });
    };
    const unacked = (
      k: string,
      xs: unknown,
      other: unknown,
      isReal: boolean,
    ): unknown => {
      if (k !== 'probes' || !Array.isArray(xs) || !Array.isArray(other))
        return xs;
      return (xs as string[]).map((x) => {
        const sh = x.split(' ')[0];
        const o = (other as string[]).find((y) => y.split(' ')[0] === sh);
        if (!o) return x;
        const [m, r] = isReal ? [o, x] : [x, o];
        const owes = real.shells.find((z) => z.id === sh)?.roomOwes();
        return owes && m.endsWith(' true') && r.endsWith(' false')
          ? x.replace(/ (true|false)$/, ' ~')
          : x;
      });
    };
    const told = new Map<string, string>();
    const unchanged = (xs: string[]) => {
      for (let i = 0; i < xs.length; i++) {
        const [sh, , k, ...rest] = xs[i].split(' ');
        const at = sh + ' ' + k;
        const now = rest.join(' ');
        if (told.get(at) === now) xs.splice(i--, 1);
        else told.set(at, now);
      }
    };
    const roomWait = new Set<string>();
    const roomWaits = (m: string[], r: string[]) => {
      const owes = (id: string) =>
        !!real.shells.find((z) => z.id === promiseOf.get(id))?.owedInStep;
      const id = (x: string) => x.split(' ')[0];
      for (let i = r.length - 1; i >= 0; i--)
        if (roomWait.delete(id(r[i]))) r.splice(i, 1);
      for (let i = m.length - 1; i >= 0; i--) {
        const w = id(m[i]);
        if (!w.startsWith('W') || !m[i].endsWith(' ok') || !owes(w)) continue;
        m.splice(i, 1);
        const at = r.findIndex((x) => id(x) === w);
        if (at >= 0) r.splice(at, 1);
        else roomWait.add(w);
      }
    };
    trail = (gi: number) =>
      groups
        .slice(Math.max(0, gi - 10), gi + 1)
        .map((g) => {
          const acts = log
            .slice(g.from, g.to)
            .flatMap((e) =>
              e.k === 'call' && e.via !== 'schedule'
                ? [`(${e.what} ${e.shell} at cb)`]
                : e.k === 'mk' && e.via !== 'schedule'
                  ? [`(mk ${e.shell} at cb)`]
                  : e.k === 'act' && e.act !== 'return'
                    ? [`[${e.act} ${e.shell} cb${e.n}]`]
                    : [],
            );
          return [g.what, ...acts].join(' ');
        })
        .join(' / ');
    dumpOf = (gi: number) => {
      const out: string[] = [];
      const ks = DEBUG?.endsWith(':all')
        ? groups.map((_, i) => i).filter((i) => i <= gi)
        : [gi - 1, gi];
      for (const k of ks) {
        const g = groups[k];
        if (!g) continue;
        out.push(`== model group ${k}: ${g.what}`);
        for (let i = g.from; i < g.to; i++)
          out.push('  ' + JSON.stringify(log[i]));
      }
      out.push(
        `== real group ${gi - 1}`,
        ...real.prevTrace.map((x) => '  ' + x),
        `== real group ${gi}`,
        ...real.trace.map((x) => '  ' + x),
      );
      return out;
    };
    for (let gi = 0; gi < groups.length; gi++) {
      const g = groups[gi];
      real.reset();
      real.setPlans(plansOf(log, g));
      const mv = modelView(log, g, own, reqs, tabOf);
      unchanged(mv.status);
      if (mv.calls.some((c) => c.endsWith(' claim snap')))
        return { kind: 'cut', rule: 'a snapshot claim of the model', step: gi };
      const first = log[g.from];
      const stepTo = log.findIndex((x, i) => i > g.from && x.k === 'step');
      const end = stepTo < 0 || stepTo > g.to ? g.to : stepTo;
      for (let i = g.from; i < g.to; i++) {
        const e = log[i];
        if (e.k === 'call' && e.what === 'close') closedBy.add(e.shell);
        else if (e.k === 'call' && e.what === 'write' && closedBy.has(e.shell))
          frozen.add(e.shell);
      }
      if (first.k === 'step' && first.what === 'lock') real.locks?.judge();
      for (let i = g.from + 1; i < end; i++) {
        const e = log[i];
        if (e.k === 'mhear' || (e.k === 'mfree' && !e.death)) {
          real.trace.push('> ' + JSON.stringify(e));
          if (e.k !== 'mhear') real.locks?.free();
          else {
            const [tab, k] = (reqs.get(e.req) ?? '? #0').split(' #');
            real.locks?.hear(tab, Number(k), e.what);
          }
          continue;
        }
        if (
          (e.k === 'mk' && e.via === 'schedule') ||
          e.k === 'kill' ||
          (e.k === 'call' && e.via === 'schedule') ||
          (e.k === 'del' && e.phase === 'answer') ||
          (e.k === 'j' && e.w === 0 && (e.e.k === 'land' || e.e.k === 'answer'))
        )
          real.trace.push('> ' + JSON.stringify(e));
        if (e.k === 'mk' && e.via === 'schedule')
          real.inTab(e.tab, () => real.mkShell(e.shell, e.tab, e.mode));
        else if (e.k === 'kill') real.kill(e.tab);
        else if (e.k === 'call' && e.via === 'schedule') {
          const sh = real.shell(e.shell);
          if (sh.dead) continue;
          switch (e.what) {
            case 'write':
              real.write(sh, e.records);
              TestBed.tick();
              break;
            case 'close':
              sh.ref.close();
              break;
            case 'clear':
              real.track(
                e.id as string,
                real.inTab(sh.tab, () => sh.ref.clearOutbox()),
              );
              break;
            case 'whenAcked':
              real.track(e.id as string, sh.ref.whenAcked());
              break;
            case 'eject':
            case 'outdated': {
              const ok = real.eject(
                sh,
                e.what === 'eject' ? (e.reason ?? 'kicked') : 'schema',
              );
              if (!ok)
                return {
                  kind: 'cut',
                  rule: clearedInFactory(log, sh.id, i)
                    ? 'an eject after a clear begun inside the transport factory (the real takes up no transport)'
                    : 'an eject with no connection on the real side',
                  step: gi,
                };
              break;
            }
            case 'drop':
              real.drop(sh);
              break;
            case 'connect': {
              real.connectFor = sh.id;
              const n = sh.connN;
              for (let t = 0; t < 50 && sh.connN === n; t++)
                vi.advanceTimersToNextTimer();
              break;
            }
          }
        } else if (e.k === 'del' && e.phase === 'answer') {
          const at = delOf.get(e.call);
          const c = at ? real.shell(at.shell).dels[at.k] : undefined;
          if (!c)
            return differ(
              gi,
              g,
              'calls',
              'a delete the real shell did not issue',
              e.call,
              null,
            );
          real.answerDel(c, e.ok);
        } else if (
          e.k === 'j' &&
          e.w === 0 &&
          (e.e.k === 'land' || e.e.k === 'answer')
        ) {
          const at = callOf.get(e.e.call);
          const c = at ? real.shell(at.shell).calls[at.k] : undefined;
          if (!c)
            return differ(
              gi,
              g,
              'calls',
              'a store call the real shell did not issue',
              e.e.call,
              null,
            );
          if (e.e.k === 'land') real.land(c, e.e.result);
          else {
            const a = e.e.answer;
            real.answer(c, a, e.e.reason ?? 'io');
            if (a === 'stored' && c.landed === 'stored') real.noteStored(c);
          }
        }
      }
      await drain();
      real.probe();
      if (real.displaced)
        return {
          kind: 'cut',
          rule: 'the relay displaced a connection of the same client',
          step: gi,
        };
      if (real.otherTimer)
        return {
          kind: 'cut',
          rule: "a reconnect fired another shell's reconnect timer too",
          step: gi,
        };
      if (real.ownRefused)
        return {
          kind: 'cut',
          rule: "the session's own batch was refused (the model's shell ends 'moved' at its next write)",
          step: gi,
        };
      if (real.tookRank)
        return {
          kind: 'cut',
          rule: "the session's own batch took the rank of a claim of the model's",
          step: gi,
        };
      if (
        !subsequence(
          collapse(byShell(mv.health) as string[]),
          collapse(byShell(real.view.health) as string[]),
          (m, r) => real.healthFits(m, r),
        )
      )
        return differ(gi, g, 'health', g.what, mv.health, real.view.health);
      roomWaits(mv.settles, real.view.settles);
      for (const k of KEYS) {
        const a = JSON.stringify(
          byShell(
            unacked(
              k,
              busy(k, mask(k, mv[k]), real.view[k], false),
              real.view[k],
              false,
            ),
          ),
        );
        const b = JSON.stringify(
          byShell(
            unacked(
              k,
              busy(k, mask(k, real.view[k]), mv[k], true),
              mv[k],
              true,
            ),
          ),
        );
        if (a !== b)
          return differ(
            gi,
            g,
            k,
            g.what,
            JSON.parse(a) as unknown,
            JSON.parse(b) as unknown,
          );
      }
    }
    const ml = (() => {
      const fin = [...log]
        .reverse()
        .find(
          (e) =>
            e.k === 'j' &&
            e.w === 0 &&
            e.e.k === 'settle' &&
            e.e.hid.startsWith('L'),
        );
      return fin && fin.k === 'j' && fin.e.k === 'settle' && fin.e.ok
        ? ((fin.e.value as { state: readonly number[] }).state ?? [])
        : null;
    })();
    const fr = firstRecords(log, own);
    const mt =
      ml?.map((r) => (fr.has(r) ? 'born:' + fr.get(r) : String(r))) ?? null;
    const rt = real.finalRecords();
    if (rt === null)
      return {
        kind: 'cut',
        rule: 'the real store holds a snapshot at the end',
        step: groups.length,
      };
    if (JSON.stringify(mt) !== JSON.stringify(rt))
      return differ(
        groups.length,
        { from: 0, to: 0, what: 'final load' },
        'final',
        'final load',
        mt,
        rt,
      );
    return { kind: 'whole', steps: groups.length };
  } finally {
    real.dispose();
  }
}

let lastNotes: string[] = [];
let trail: (gi: number) => string = () => '';
let dumpOf: (gi: number) => string[] = () => [];
function differ(
  step: number,
  g: Group,
  key: string,
  what: string,
  model: unknown,
  real: unknown,
): Outcome {
  return {
    kind: 'differ',
    step,
    what: `${g.what}: ${what}`,
    key,
    model,
    real,
    notes: [...lastNotes, 'TRAIL ' + trail(step)],
    dump: DEBUG ? dumpOf(step) : undefined,
  };
}

// ---- pins: schedules written step by step, the follow-ups taken at once

type Pin = Driven & { s: (i: number) => Shell };
function pinWorld(more: Partial<SCfg> = {}): Pin {
  const w = new SWorld(scfgOf(MUTANT, more));
  w.durable.split = false;
  const forced = new Set<number>();
  return { w, forced, s: (i) => w.shells[i] };
}
const P = {
  step(p: Pin, what: string, fn: () => void) {
    p.w.step(what, fn);
    follow(p.w, p.forced);
  },
  mk(p: Pin, mode: Mode = 'queue', tab?: string): Shell {
    let s: Shell | null = null;
    const t = tab ?? p.w.tab();
    P.step(p, `mk ${t} ${mode}`, () => void (s = p.w.mkShell(t, mode)));
    return s as unknown as Shell;
  },
  /** The page hears every judgment not yet heard, in judgment order, each in a step of its own. */
  hearAll(p: Pin) {
    for (let h = p.w.locks?.hearings[0]; h; h = p.w.locks?.hearings[0]) {
      const x = h;
      P.step(p, `hear ${x.what} ${x.r.req}`, () => p.w.locks?.hear(x));
    }
  },
  /** The manager's step, a release let go before it freed first, then every judgment heard in order. */
  lock(p: Pin) {
    if (p.w.locks?.freeDue()) {
      P.step(p, 'free', () => p.w.locks?.free());
      P.hearAll(p);
    }
    P.step(p, 'lock', () => p.w.locks?.step());
    P.hearAll(p);
  },
  del(p: Pin, s: Shell, ok = true) {
    const d = p.w.dels.find((x) => x.shell === s && !x.answered);
    if (d) P.step(p, `del ${d.id}`, () => p.w.answerDel(d, ok));
  },
  read(p: Pin, s: Shell, fail = false) {
    const c = p.w.durable.calls.find(
      (x) => x.kind === 'get' && !x.answered && p.w.ownerOf(0, x.inst) === s,
    );
    if (c)
      P.step(p, `read ${c.id}`, () =>
        fail ? p.w.durable.failRead(c, 'io-read') : p.w.durable.read(c),
      );
  },
  claim(p: Pin, s: Shell) {
    return p.w.durable.calls.find(
      (x) => x.kind !== 'get' && !x.answered && p.w.ownerOf(0, x.inst) === s,
    );
  },
  land(p: Pin, c: Call | undefined) {
    if (c) P.step(p, `land ${c.id}`, () => p.w.durable.land(c));
  },
  answer(p: Pin, c: Call | undefined, a?: Answer) {
    if (c)
      P.step(p, `answer ${c.id}`, () =>
        p.w.durable.answer(c, a ?? (c.landed as Answer)),
      );
  },
  flush(p: Pin, s: Shell, a?: Answer) {
    const c = P.claim(p, s);
    if (!c) return;
    if (a !== 'unknown') P.land(p, c);
    P.answer(p, c, a);
  },
  app(
    p: Pin,
    s: Shell,
    what: Parameters<SWorld['appCall']>[1],
    reason?: string,
  ) {
    P.step(
      p,
      `${what} ${s.id}`,
      () => void p.w.appCall(s, what, 'schedule', reason ?? null),
    );
  },
  boot(p: Pin, s: Shell) {
    if (p.w.locks && s.mode !== 'off') P.lock(p);
    P.del(p, s);
    P.read(p, s);
    P.read(p, s);
    if (!s.started) P.flush(p, s);
  },
  settleAll(p: Pin) {
    const w = p.w;
    for (let k = 0; k < 400; k++) {
      if (w.locks?.due() || w.locks?.freeDue() || w.locks?.hearDue()) {
        P.lock(p);
        continue;
      }
      const d = w.dels.find((x) => !x.answered && !x.silent && !x.shell.dead);
      if (d) {
        P.step(p, `del ${d.id}`, () => w.answerDel(d, true));
        continue;
      }
      const D = w.durable;
      const g = D.calls.find((c) => c.kind === 'get' && !c.answered);
      if (g) {
        P.step(p, `read ${g.id}`, () => D.read(g));
        continue;
      }
      const c = D.calls.find(
        (x) => x.kind !== 'get' && !x.landed && !x.dropped,
      );
      if (c) {
        P.land(p, c);
        continue;
      }
      const a = D.calls.find(
        (x) => x.kind !== 'get' && x.landed && !x.answered && !x.silent,
      );
      if (a) {
        P.answer(p, a);
        continue;
      }
      break;
    }
    finalLoad(w);
  },
};

const report = (o: Outcome) =>
  o.kind === 'differ'
    ? `differ at step ${o.step} (${o.what}) on ${o.key}\n  model: ${JSON.stringify(o.model)}\n  real:  ${JSON.stringify(o.real)}\n  notes: ${(o as { notes?: string[] }).notes?.slice(-8).join(' / ')}`
    : o.kind === 'cut'
      ? `cut at step ${o.step}: ${o.rule}`
      : o.kind;

let warn: ReturnType<typeof vi.spyOn>;
let random: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
  });
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  random = vi.spyOn(Math, 'random').mockImplementation(() => jitter());
});
afterEach(() => {
  warn.mockRestore();
  random.mockRestore();
  vi.useRealTimers();
});

async function outcome(p: Pin): Promise<string> {
  return report(await transcribe(p));
}
const TAKES =
  "cut at step 18: the session's own batch took the rank of a claim of the model's";

describe('TRANSCRIPTION shell: pinned schedules', () => {
  it("A closes with an append out, then B boots and A's late append lands: B's welcome batch took that rank on the real side (cut, a seam)", async () => {
    const p = pinWorld();
    const a = P.mk(p);
    P.boot(p, a);
    P.app(p, a, 'write');
    const late = P.claim(p, a);
    P.app(p, a, 'close');
    const b = P.mk(p);
    P.boot(p, b);
    P.land(p, late);
    P.app(p, b, 'write');
    P.flush(p, b);
    P.answer(p, late);
    P.settleAll(p);
    expect(await outcome(p)).toBe(TAKES);
  });
  it("A closes with an append out, then B boots: B's write lands first, A's late append is REFUSED", async () => {
    const p = pinWorld();
    const a = P.mk(p);
    P.boot(p, a);
    P.app(p, a, 'write');
    const late = P.claim(p, a);
    P.app(p, a, 'close');
    const b = P.mk(p);
    P.boot(p, b);
    P.app(p, b, 'write');
    P.flush(p, b);
    P.land(p, late);
    P.answer(p, late);
    P.settleAll(p);
    expect(await outcome(p)).toBe('whole');
  });
  for (const a of ['refused', 'unknown'] as const)
    it(`the first record ${a === 'refused' ? 'REFUSED (another writer took rank 1)' : 'answered UNKNOWN'}: a boot ending, the lock released in that step`, async () => {
      const p = pinWorld({ locks: a !== 'refused' });
      const s = P.mk(p);
      const o = a === 'refused' ? P.mk(p) : null;
      if (p.w.locks) P.lock(p);
      for (const x of [s, o]) {
        if (!x) continue;
        P.del(p, x);
        P.read(p, x);
        P.read(p, x);
      }
      const c = P.claim(p, s);
      if (o) {
        P.flush(p, o);
        P.land(p, c);
        P.answer(p, c);
      } else P.answer(p, c, 'unknown');
      P.app(p, s, 'whenAcked');
      P.settleAll(p);
      expect(await outcome(p)).toBe('whole');
    });
  for (const how of ['close', 'eject', 'outdated'] as const)
    it(`live, a write stored, then ended by ${how}`, async () => {
      const p = pinWorld();
      const s = P.mk(p);
      P.boot(p, s);
      P.app(p, s, 'write');
      P.flush(p, s);
      P.app(p, s, 'whenAcked');
      P.app(p, s, how, how === 'eject' ? 'kicked' : undefined);
      P.app(p, s, 'whenAcked');
      P.app(p, s, 'clear');
      P.settleAll(p);
      expect(await outcome(p)).toBe('whole');
    });
  for (const a of ['stored', 'refused', 'unknown'] as const)
    it(`a clear while running, its batch answered ${a}${a === 'refused' ? " (no lock: a second tab's connection displaces the first at the relay, a cut)" : ''}`, async () => {
      const p = pinWorld({ locks: a !== 'refused' });
      const s = P.mk(p);
      P.boot(p, s);
      P.app(p, s, 'write');
      P.flush(p, s);
      if (a === 'refused') {
        const o = P.mk(p);
        P.boot(p, o);
        P.app(p, o, 'write');
        P.flush(p, o);
      }
      P.app(p, s, 'clear');
      P.app(p, s, 'whenAcked');
      const c = P.claim(p, s);
      if (a !== 'unknown') P.land(p, c);
      P.answer(p, c, a === 'unknown' ? 'unknown' : undefined);
      P.settleAll(p);
      expect(await outcome(p)).toBe(
        a === 'refused'
          ? 'cut at step 12: the relay displaced a connection of the same client'
          : 'whole',
      );
    });
  it('a clear after an eject when nobody else has the journal: through ifAvailable, it resolves when its batch is stored', async () => {
    const p = pinWorld();
    const s = P.mk(p);
    P.boot(p, s);
    P.app(p, s, 'write');
    P.flush(p, s);
    P.app(p, s, 'eject', 'kicked');
    P.app(p, s, 'clear');
    P.settleAll(p);
    expect(await outcome(p)).toBe('whole');
  });
  it('a store call that never answers: the shell stays live, a close still releases in its step', async () => {
    const p = pinWorld();
    const s = P.mk(p);
    P.boot(p, s);
    P.app(p, s, 'write');
    const c = P.claim(p, s);
    if (c) c.silent = true;
    P.land(p, c);
    P.app(p, s, 'whenAcked');
    P.app(p, s, 'close');
    P.settleAll(p);
    expect(await outcome(p)).toBe('whole');
  });
  it("a clearOutbox() made in onEject after an eject, nobody else holding the lock: the tab's broker sends no request beside its own letting go; it probes once that release is freed and its settlement heard, is granted, and the clear wipes (a regression: it was answered 'busy')", async () => {
    const p = pinWorld();
    const s = P.mk(p);
    P.boot(p, s);
    P.app(p, s, 'write');
    P.flush(p, s);
    p.w.adv = (_n, kind, sh) =>
      sh === s && kind === 'eject' ? 'clear' : 'return';
    P.app(p, s, 'eject', 'kicked');
    p.w.adv = () => 'return';
    P.settleAll(p);
    const clear = p.w.log.find(
      (e) => e.k === 'call' && e.what === 'clear' && e.shell === s.id,
    );
    expect(clear && clear.k === 'call' ? clear.via : null).not.toBe('schedule');
    expect(
      p.w.log.filter((e) => e.k === 'psettle' && e.shell === s.id).at(-1),
    ).toMatchObject({ ok: true });
    expect(await outcome(p)).toBe('whole');
  });
  it("a clear after an ending meets another tab's later work: B wrote and stored after A was ejected, so A's clear rejects 'moved' and wipes nothing", async () => {
    const p = pinWorld();
    const a = P.mk(p);
    P.boot(p, a);
    P.app(p, a, 'write');
    P.flush(p, a);
    P.app(p, a, 'eject', 'kicked');
    const b = P.mk(p);
    P.boot(p, b);
    P.app(p, b, 'write');
    P.flush(p, b);
    P.app(p, b, 'close');
    P.app(p, a, 'clear');
    P.settleAll(p);
    const settled = p.w.log.filter(
      (e) => e.k === 'psettle' && e.shell === a.id,
    );
    expect(settled.at(-1)).toMatchObject({ ok: false, reason: 'moved' });
    expect(await outcome(p)).toBe('whole');
  });
  it("two shells of one tab ask while its probe is out: one request at the manager, the second waits, is told 'held' at the grant, and is granted through a probe of its own once the holder's release is freed and its settlement heard", async () => {
    const reqs = () =>
      p.w.log
        .filter((e) => e.k === 'mreq')
        .map((e) => e.k === 'mreq' && e.ifAvailable);
    const p = pinWorld();
    const a = P.mk(p);
    const b = P.mk(p, 'queue', a.tab);
    P.boot(p, a);
    P.app(p, a, 'write');
    P.flush(p, a);
    P.app(p, a, 'close');
    P.settleAll(p);
    expect(b.status).toBe('live');
    expect(reqs()).toEqual([true, true]);
    expect(await outcome(p)).toBe('whole');
  });
  it("two memory journals answer in the order their calls were made: B and C (ephemeral, over memory beside the tab's holder) write in one turn; B writes again in its send callback, C closes B in its own; C's write is stored and sent before B's second, so B never sends it (a regression: the model answered one memory journal to its end first)", async () => {
    const p = pinWorld();
    const a = P.mk(p);
    P.boot(p, a);
    const b = P.mk(p, 'ephemeral', a.tab);
    const c = P.mk(p, 'ephemeral', a.tab);
    let wrote = false;
    p.w.adv = (_n, kind, sh) => {
      if (kind !== 'send') return 'return';
      if (sh === b && !wrote) return ((wrote = true), 'write');
      return sh === c ? 'close' : 'return';
    };
    p.w.aim = (_n, sh) => (sh === c ? [b] : [sh]);
    P.step(p, `write ${b.id}, ${c.id}`, () => {
      p.w.appCall(b, 'write');
      p.w.appCall(c, 'write');
    });
    p.w.adv = () => 'return';
    P.settleAll(p);
    const sends = p.w.log.filter(
      (e) => e.k === 'cb' && e.kind === 'send' && e.shell === b.id,
    );
    expect(sends.length).toBe(1);
    expect(await outcome(p)).toBe('whole');
  });
  it("the model's KNOWN DIFFERENCE does not show: an ephemeral shell closed in the step that issued its memory load resolves its waiter on both sides (the real answers not clean only after a fallback, which the model answers within its step)", async () => {
    const p = pinWorld();
    const a = P.mk(p);
    P.boot(p, a);
    const e = P.mk(p, 'ephemeral');
    P.app(p, e, 'whenAcked');
    let closed = false;
    p.w.adv = (_n, kind, s) => {
      if (closed || s !== e || kind !== 'status') return 'return';
      closed = true;
      return 'return';
    };
    P.step(p, 'lock', () => {
      p.w.locks?.step();
      p.w.appCall(e, 'close');
    });
    P.settleAll(p);
    expect(await outcome(p)).toBe('whole');
  });
});

/** A write and an ending in one step (the write's turn): the ending's close hands the write over, before the lock is let go. */
function handedOver(how: 'close' | 'eject' | 'outdated' | 'clear then close') {
  const p = pinWorld();
  const a = P.mk(p);
  P.boot(p, a);
  const acts: Parameters<SWorld['appCall']>[1][] =
    how === 'clear then close' ? ['write', 'clear', 'close'] : ['write', how];
  P.step(p, `${acts.join(', ')} ${a.id}`, () => {
    for (const x of acts)
      p.w.appCall(a, x, 'schedule', x === 'eject' ? 'kicked' : null);
  });
  return { p, a, late: P.claim(p, a) };
}

describe('TRANSCRIPTION shell: what an ending hands over, and its place before the letting go', () => {
  for (const how of ['close', 'eject', 'outdated', 'clear then close'] as const)
    it(`a write and ${how === 'clear then close' ? 'a clear, then a close' : how === 'close' ? 'a close' : `an ${how}`} in one turn: the one claim handed over is issued before the lock is let go, and lands STORED`, async () => {
      const { p, a, late } = handedOver(how);
      expect(late).toBeDefined();
      expect(p.w.log.some((e) => e.k === 'mrel')).toBe(true);
      expect(handedIn(p)).toBe(how !== 'clear then close');
      P.land(p, late);
      P.answer(p, late);
      void a;
      P.settleAll(p);
      expect(await outcome(p)).toBe('whole');
    });
  it('the handed-over append is REFUSED: the next tab loaded and stored first', async () => {
    const { p, late } = handedOver('close');
    const b = P.mk(p);
    P.boot(p, b);
    P.app(p, b, 'write');
    P.flush(p, b);
    P.land(p, late);
    P.answer(p, late);
    P.settleAll(p);
    expect(await outcome(p)).toBe('whole');
  });
  it("the handed-over append is held back past the next tab's load, then lands: on the real side the next tab's welcome batch took that rank first (cut, a seam); the model's next tab ends 'moved' at its first write", async () => {
    const { p, late } = handedOver('close');
    const b = P.mk(p);
    P.boot(p, b);
    P.land(p, late);
    P.answer(p, late);
    P.app(p, b, 'write');
    P.flush(p, b);
    P.settleAll(p);
    expect(p.w.shells[1].reason).toBe('moved');
    expect(await outcome(p)).toBe(
      "cut at step 17: the session's own batch took the rank of a claim of the model's",
    );
  });
  it('the handed-over append never lands: the next tab boots over what was stored before it', async () => {
    const { p, late } = handedOver('close');
    if (late) late.dropped = true;
    const b = P.mk(p);
    P.boot(p, b);
    P.app(p, b, 'write');
    P.flush(p, b);
    P.settleAll(p);
    expect(await outcome(p)).toBe('whole');
  });
  it('the tab dies after the close with the handed-over append out: it still lands, and a later load holds it', async () => {
    const { p, a, late } = handedOver('close');
    P.step(p, `kill ${a.tab}`, () => p.w.kill(a.tab));
    P.land(p, late);
    const b = P.mk(p);
    P.boot(p, b);
    P.settleAll(p);
    expect(await outcome(p)).toBe('whole');
  });
});

type Stage = 'probe' | 'queued' | 'del' | 'load1' | 'load2' | 'born' | 'live';
const STAGES: readonly Stage[] = [
  'probe',
  'queued',
  'del',
  'load1',
  'load2',
  'born',
  'live',
];
function atStage(stage: Stage): { p: Pin; s: Shell } {
  const p = pinWorld();
  if (stage === 'queued') P.boot(p, P.mk(p));
  const s = P.mk(p);
  if (stage === 'probe') return { p, s };
  P.lock(p);
  if (stage === 'queued' || stage === 'del') return { p, s };
  P.del(p, s);
  if (stage === 'load1') return { p, s };
  P.read(p, s);
  if (stage === 'load2') return { p, s };
  P.read(p, s);
  if (stage === 'born') return { p, s };
  P.flush(p, s);
  return { p, s };
}

describe('TRANSCRIPTION shell: each ending at each await of the boot (table)', () => {
  for (const stage of STAGES)
    for (const how of ['close', 'clear then close'] as const)
      it(`${how} at the await '${stage}', a waiter open`, async () => {
        const { p, s } = atStage(stage);
        P.app(p, s, 'whenAcked');
        if (how !== 'close') P.app(p, s, 'clear');
        P.app(p, s, 'close');
        P.app(p, s, 'whenAcked');
        P.settleAll(p);
        expect(await outcome(p)).toBe('whole');
      });
  it("the 'start' await is not reached on the real side: the real boot starts in the step of the load's answer (a seam)", () => {
    expect(STAGES).not.toContain('start');
  });
});

// ---- the sweeps: the model spec's options, re-declared

type SweepName =
  | 'base'
  | 'nolock'
  | 'off'
  | 'orderly'
  | 'throws'
  | 'crash'
  | 'long'
  | 'again'
  | 'single'
  | 'beside'
  | 'line';
const SWEEP_SEEDS: Readonly<Record<SweepName, number>> = {
  base: 180,
  nolock: 80,
  off: 60,
  orderly: 100,
  throws: 100,
  crash: 600,
  long: 40,
  again: 120,
  single: 80,
  beside: 100,
  line: 200,
};
const SEED_BASE: Readonly<Record<SweepName, number>> = {
  base: 1000,
  nolock: 5000,
  off: 7000,
  orderly: 9000,
  throws: 12000,
  crash: 20000,
  long: 30000,
  again: 40000,
  single: 50000,
  beside: 60000,
  line: 70000,
};
function sweepOpts(
  name: SweepName,
  seed: number,
): { cfg: Partial<SCfg>; o: RunOpts } {
  const trigger = NO_TRIGGER
    ? null
    : seed % 3 === 1
      ? 1
      : seed % 3 === 2
        ? 2
        : null;
  const journal = { mutant: 'none' as const, fold: APPEND, trigger };
  const common: RunOpts = {
    steps: 70 + (seed % 41),
    unknown: 0.05,
    silent: 0.02,
    delSilent: 0.02,
    readFail: 0.03,
    kill: 0.015,
    adv: 0.25,
    clearOut: 2,
    closePending: 2,
    anyThrown: true,
    reporterFails: 0.3,
    other: 0.3,
  };
  switch (name) {
    case 'base':
      return {
        cfg: { journal },
        o: {
          ...common,
          tabs: 4,
          modes: ['queue', 'queue', 'ephemeral'],
          late: 0.4,
          lockW: 12,
          hearW: 14,
        },
      };
    case 'nolock':
      return { cfg: { journal, locks: false }, o: { ...common, tabs: 3 } };
    case 'off':
      return { cfg: { journal }, o: { ...common, tabs: 3, modes: ['off'] } };
    case 'orderly':
      return {
        cfg: { journal, orderly: true },
        o: {
          ...common,
          tabs: 3,
          modes: ['queue', 'ephemeral'],
          land: 0.5,
          lockW: 14,
          hearW: 20,
        },
      };
    case 'long':
      return {
        cfg: { journal },
        o: {
          ...common,
          steps: 220,
          tabs: 4,
          modes: ['queue', 'queue', 'ephemeral'],
          maxShells: 24,
          silent: 0.06,
          land: 0.6,
          answer: 0.6,
          read: 1,
          late: 0.2,
        },
      };
    case 'crash':
      return {
        cfg: { journal },
        o: {
          ...common,
          steps: 60,
          kill: 0,
          delSilent: 0,
          silent: 0,
          tabs: 3,
          killAt: seed % 60,
        },
      };
    case 'again':
      return {
        cfg: { journal },
        o: {
          ...common,
          tabs: 1 + (seed % 2),
          oneShellPerTab: true,
          closeW: 0.05,
          ejectW: 1.5,
          endedCloseW: 0.05,
          kill: 0.005,
          unknown: 0.12,
          silent: 0.08,
          clearAgain: 6,
          late: 1,
          closePending: 0,
          acts: ['throw', 'clear', 'write', 'shell'],
        },
      };
    case 'beside':
      return {
        cfg: { journal },
        o: {
          ...common,
          tabs: 1,
          oneShellPerTab: true,
          closeW: 0.05,
          ejectW: 0.5,
          ejectOut: 6,
          endedCloseW: 0.05,
          kill: 0.005,
          clearBesideOut: 12,
          lateOwn: 0.03,
          closePending: 0,
          acts: ['throw', 'write', 'shell'],
        },
      };
    case 'single':
      return {
        cfg: { journal },
        o: {
          ...common,
          tabs: 1,
          modes: ['queue', 'ephemeral', 'off'],
          maxShells: 12,
          adv: 0.4,
          acts: ['throw', 'close', 'clear', 'write', 'shell', 'shell'],
          closeW: 1,
          ejectW: 1,
          kill: 0.005,
          transportClear: 0.15,
          clearingEject: 3,
        },
      };
    case 'line':
      return {
        cfg: { journal },
        o: {
          ...common,
          tabs: 1 + (seed % 2),
          modes: ['queue', 'queue', 'queue', 'ephemeral'],
          maxShells: 14,
          adv: 0.6,
          acts: ['close', 'shell', 'shell', 'shell', 'clear', 'write'],
          closeW: 1,
          besideW: 2.5,
          askerCloseW: 5,
          hearW: 6,
          holderCloseW: 0.3,
          kill: 0.01,
        },
      };
    case 'throws':
      return {
        cfg: { journal },
        o: {
          ...common,
          tabs: 3,
          adv: 0.5,
          acts: ['throw', 'throw', 'throw', 'close', 'clear', 'write', 'shell'],
          kill: 0,
        },
      };
  }
}

/** The first differing item of a key, model against real, as one line. */
function shapeOf(o: Extract<Outcome, { kind: 'differ' }>): string {
  const a = Array.isArray(o.model) ? (o.model as unknown[]) : [o.model];
  const b = Array.isArray(o.real) ? (o.real as unknown[]) : [o.real];
  let i = 0;
  while (
    i < a.length &&
    i < b.length &&
    JSON.stringify(a[i]) === JSON.stringify(b[i])
  )
    i++;
  const strip = (x: unknown) =>
    String(x ?? '-')
      .replace(/\bs\d+\b/g, 's')
      .replace(/\b[WC]\d+\b/g, 'P')
      .replace(/\d+,?/g, 'n');
  return `${o.key}: model ${strip(a[i])} | real ${strip(b[i])}`;
}

type Tally = {
  runs: number;
  whole: number;
  cut: Map<string, number>;
  cutFirst: Map<string, number>;
  differ: Map<string, { n: number; first: string }>;
  /** Runs in which an ending handed a write over: a claim issued in a step of a write and an ending. */
  handed: number;
  /** Every differing run, in seed order: sweep:seed, the step, the key. */
  differing: { readonly run: string; readonly line: string }[];
};
async function sweepRun(
  name: SweepName,
  seeds = SWEEP_SEEDS[name],
): Promise<Tally> {
  const t: Tally = {
    runs: 0,
    whole: 0,
    cut: new Map(),
    cutFirst: new Map(),
    differ: new Map(),
    differing: [],
    handed: 0,
  };
  const verdicts: string[] = [];
  for (let k = 0; k < seeds; k++) {
    const seed = SEED_BASE[name] + k;
    const { cfg, o } = sweepOpts(name, seed);
    const d = drive(scfgOf(MUTANT, cfg), seed, o, handsOver(seed) ? HAND_W : 0);
    if (handedIn(d)) t.handed++;
    const out = await transcribe(d, seed);
    verdicts.push(
      `${name}:${seed} ${out.kind === 'whole' ? 'whole' : out.kind === 'cut' ? `cut at ${out.step}: ${out.rule}` : `differ at ${out.step} on ${out.key}`}`,
    );
    t.runs++;
    if (out.kind === 'whole') t.whole++;
    else if (out.kind === 'cut') {
      t.cut.set(out.rule, (t.cut.get(out.rule) ?? 0) + 1);
      if (!t.cutFirst.has(out.rule)) t.cutFirst.set(out.rule, seed);
    } else {
      t.differing.push({
        run: `${name}:${seed}`,
        line: `${name}:${seed} at step ${out.step} on ${out.key}`,
      });
      const sh = shapeOf(out);
      const cur = t.differ.get(sh);
      if (cur) cur.n++;
      else t.differ.set(sh, { n: 1, first: `seed ${seed}: ${report(out)}` });
    }
  }
  if (VERDICTS)
    (
      globalThis as {
        process?: {
          getBuiltinModule(m: 'node:fs'): {
            appendFileSync(p: string, s: string): void;
          };
        };
      }
    ).process
      ?.getBuiltinModule('node:fs')
      .appendFileSync(VERDICTS, verdicts.join('\n') + '\n');
  return t;
}
/** Whether some step of a write and an ending saw a claim of the log issued by the ending shell's instance. */
const handedIn = (d: Driven): boolean => {
  const own = ownersOf(d.w.log);
  let shell: string | null = null;
  for (const e of d.w.log) {
    if (e.k === 'step')
      shell =
        /^write, (close|eject|outdated) (s\d+)$/.exec(e.what)?.[2] ?? null;
    else if (
      shell &&
      e.k === 'j' &&
      e.w === 0 &&
      e.e.k === 'issue' &&
      e.e.kind === 'claim' &&
      own.get('0:' + e.e.inst) === shell
    )
      return true;
  }
  return false;
};
const tallyText = (name: string, t: Tally) =>
  [
    `SWEEP ${name}: ${t.runs} runs, ${t.whole} whole, ${[...t.cut.values()].reduce((a, b) => a + b, 0)} cut, ${[...t.differ.values()].reduce((a, b) => a + b.n, 0)} differ, ${t.handed} with a write handed over at an ending`,
    ...[...t.cut].map(
      ([r, n]) => `  cut ${n}: ${r} (first: seed ${t.cutFirst.get(r)})`,
    ),
    ...[...t.differ].map(
      ([s, v]) =>
        `  differ ${v.n}: ${s}\n    ${v.first.replace(/\n/g, '\n    ')}`,
    ),
  ].join('\n');

const ONLY = (
  globalThis as { process?: { env: Record<string, string | undefined> } }
).process?.env['TS4_SWEEP'];
const LIMIT = Number(
  (globalThis as { process?: { env: Record<string, string | undefined> } })
    .process?.env['TS4_SEEDS'] ?? 0,
);

const DEBUG = (
  globalThis as { process?: { env: Record<string, string | undefined> } }
).process?.env['TS4_DEBUG'];

const TALLY = !!(
  globalThis as { process?: { env: Record<string, string | undefined> } }
).process?.env['TS4_TALLY'];

describe.skipIf(!DEBUG)('TRANSCRIPTION shell: one run read', () => {
  it('prints the differing step of one run, both sides', async () => {
    const [name, seed] = (DEBUG ?? '').split(':') as [
      SweepName,
      string,
      string?,
    ];
    const { cfg, o } = sweepOpts(name, Number(seed));
    const out = await transcribe(
      drive(
        scfgOf(MUTANT, cfg),
        Number(seed),
        o,
        handsOver(Number(seed)) ? HAND_W : 0,
      ),
      Number(seed),
    );
    expect(
      [
        report(out),
        ...(out.kind === 'cut'
          ? dumpOf(out.step)
          : ((out as { dump?: string[] }).dump ?? [])),
      ].join('\n'),
    ).toBe('');
  });
});

/** Runs that differ by a pinned, stated finding, each excused by name: sweep:seed and the pin's title. Empty: every run compares whole or is cut by a stated rule. */
const EXCUSED: readonly { readonly run: string; readonly pin: string }[] = [];

describe('TRANSCRIPTION shell: the sweeps (long)', () => {
  for (const name of Object.keys(SWEEP_SEEDS) as SweepName[])
    it.skipIf(!!ONLY && ONLY !== name)(
      `${name}: every run compares whole or is cut by a stated rule; none differs`,
      async () => {
        const t = await sweepRun(name, LIMIT || SWEEP_SEEDS[name]);
        if (TALLY) expect(tallyText(name, t)).toBe('');
        const cut = [...t.cut.values()].reduce((a, b) => a + b, 0);
        expect(t.whole + cut + t.differing.length).toBe(t.runs);
        const excused = new Set(EXCUSED.map((x) => x.run));
        const left = t.differing.filter((x) => !excused.has(x.run));
        expect(
          left.length
            ? `${left.length} runs differ: ${left
                .slice(0, 10)
                .map((x) => x.line)
                .join('; ')}`
            : 'none differs',
        ).toBe('none differs');
      },
      600_000,
    );
});
