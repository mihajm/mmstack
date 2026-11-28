import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  APPEND,
  SWorld,
  THROWN,
  appChoice,
  hash01,
  rngOf,
  scfgOf,
  type Act,
  type CbKind,
  type RunOpts,
  type SCfg,
  type SEv,
  type Shell,
  type ShellMutant,
} from './testing/shell-model';
import { fmtArgs, type Plan } from './testing/shell-transcription-world';
import {
  SeatWorld,
  emptySeatView,
  type SeatView,
} from './testing/agent-seat-transcription-world';

/**
 * TRANSCRIPTION: the shell model's schedules, played against real agent seats. A schedule runs under the
 * model's world (`testing/shell-model.ts`); its event log is then played, step by step, on real `agentSeat`
 * instances (`testing/agent-seat-transcription-world.ts`): the same seats, the same application acts at the
 * same callbacks, the same ejects, drops and reconnects. After each step (microtasks drained) both sides are
 * compared on what an observer outside the seat sees: the callbacks delivered (the eject callback, the
 * transport factory, a transport's `send`) with the status the application read inside each, how each
 * promise settled, how many throws were reported, and each seat's `status()` and `acked()` at the end of the
 * step. A run stops at its first difference.
 *
 * THE SEAT IN THE MODEL is the model's shell with no outbox: no store, no key, no lock; it asks no broker,
 * deletes nothing, reads and claims nothing of the stored journal, and boots at once over a memory journal
 * of its own. The driver makes every shell so (a shell the application makes inside a callback inherits it),
 * in all twelve of the model's sweeps, with their counts, seeds and options; a share of no-outbox shells
 * and the options that steer boxed shells (modes, locks, store answers, a call in the store's hands) are
 * therefore not read, and the boxed shells of the model's own sweeps are not played here. A step in which
 * the model's shells speak to a broker, the manager, the old slot or the stored journal differs on 'calls'.
 *
 * SEAMS (each with what it loses):
 *  - a seat has no health and tells no status: `status()` reads the session's state, and nothing notifies
 *    a change. The model's status and health callbacks are not compared; the application's acts there are
 *    played as steps of their own after the step (an application that polls), and a throw there is not drawn.
 *    Lost: `storing` and `outboxUnreadable` (a seat has neither), the ending's reason (not readable on a
 *    seat but through the eject callback), every act and throw of the model's application inside a status or
 *    health notification.
 *  - granularity: a pending start is taken at once, as a step of its own compared with the step before.
  - each step's microtasks are drained 400 rounds (400 and 2000 give the same tallies; 48 did not reach a
 *    fifth seat made inside another's transport factory).
 *  - the wire: the real relay in process; an eject or outdated ending is a frame pushed on the seat's
 *    connection, only while the model counts it connected; a drop closes the connection; a reconnect runs the
 *    fake timers to the named seat's factory. Every seat's reconnect timer is on one fake clock: the jitter
 *    rises with every draw (of two timers of one backoff set at one fake time, the first set fires first),
 *    the driver drops a seat only while no other waits to reconnect and reconnects only the one that waited
 *    longest, and a run is cut when another seat's timer fires first all the same (a seat that threw at its
 *    reconnect waits a longer backoff). A dead tab's timers are not its own. Lost: a later-lost seat
 *    reconnecting first, two seats dropped at once. A frame other than an app write is not the model's
 *    send; a write's frame is the model's send when it was not sent before and its records were written while
 *    this connection was open or being opened, or held for the first one; else it is the session's resend.
 *  - the room: the real `acked()` and `whenAcked()` also wait for the room's echo of every own write; the
 *    model has no room. A model `acked()` true against a real false at a step's end is not compared while the
 *    seat owes an echo, or once it ended in the step in which an echo came (its acknowledgement is a group of
 *    the session's own, which may not be stored at the ending); a `whenAcked()` the model resolves in a step in
 *    which the seat owed one is not compared, nor the real's later outcome of it. The other direction is
 *    compared. Lost: both on such paths, a write after an eject among them (never echoed).
 *  - a write after `close()`: the real handle is frozen; for such a seat `acked()` and its `whenAcked()`
 *    outcomes are not compared.
 *  - the room exists before the run (a seat of its own seeds it), so no seat mints the seed of an empty room.
 *  - promises settle a microtask after their cause: their order among themselves is compared, not their
 *    place among the callbacks; the order across seats inside a step is not compared.
 *
 * Each sweep asserts that no run differs; its message names the differing runs.
 *
 * TS6_TALLY prints each sweep's tally (and turns the sweeps red);
 * TS6_SWEEP and TS6_SEEDS limit a run; TS6_DEBUG=<sweep>:<seed>[:all] prints one run's differing (or cut) step
 * on both sides; TS6_EJECT_ANY and TS6_DROP_ANY lift the driver's restrictions, for a count; TS6_SETTLE sets
 * the drain; TS6_MUTANT=<mutant> plays the schedules of that mutant of the model, a control that the
 * comparison fails; TS6_VERDICTS=<file> appends every run's verdict to that file.
 */

// ---- the model's driver: every shell is a shell with no outbox, as a seat is

type Driven = {
  readonly w: SWorld;
  readonly forced: Set<number>;
};

function follow(w: SWorld, forced: Set<number>) {
  for (let k = 0; k < 100; k++) {
    const s = w.shells.find((x) => x.startPending && !x.dead);
    if (!s) return;
    w.step(`start ${s.id}`, () => s.startStep());
    forced.add(w.stepN);
  }
}

/** The mode of a shell with no outbox is not read. */
const SEAT_MODE = 'queue' as const;

type Opt = readonly [number, string, () => void];

const ENV = (
  globalThis as { process?: { env: Record<string, string | undefined> } }
).process?.env;
/** The relay ejects a client on its connection: the driver ejects a seat (or makes it outdated) only while it is connected. */
const RELAY_EJECTS_CONNECTED = !ENV?.['TS6_EJECT_ANY'];
/** A control: the sweeps' schedules run under this mutant of the model. */
const MUTANT = (ENV?.['TS6_MUTANT'] ?? 'none') as ShellMutant;
/** The real seats' reconnect timers share one clock: the driver drops a seat only while no other one waits to reconnect. */
const DROP_ANY = !!ENV?.['TS6_DROP_ANY'];
const VERDICTS = ENV?.['TS6_VERDICTS'];
const ONLY = ENV?.['TS6_SWEEP'];
const LIMIT = Number(ENV?.['TS6_SEEDS'] ?? 0);
const DEBUG = ENV?.['TS6_DEBUG'];
const TALLY = !!ENV?.['TS6_TALLY'];

/** Callbacks a seat does not have: its status is read, not told, and it has no health. */
const UNTOLD: ReadonlySet<CbKind> = new Set(['status', 'health']);

function drive(cfg: SCfg, seed: number, o: RunOpts = {}): Driven {
  const w = new SWorld(cfg);
  const forced = new Set<number>();
  for (let t = 0; t < (o.tabs ?? 2); t++) w.tab();
  const r = rngOf(seed);
  const choose = appChoice(seed, o);
  const maxShells = o.maxShells ?? 8;
  w.cap = maxShells;
  const seats = () => w.shells;
  const waiting = () =>
    seats().filter((s) => s.started && !s.ended && !s.dead && !s.connected);
  const lostAt = new Map<Shell, number>();
  const noteLost = () => {
    const now = new Set(waiting());
    for (const s of [...lostAt.keys()]) if (!now.has(s)) lostAt.delete(s);
    for (const s of now) if (!lostAt.has(s)) lostAt.set(s, w.stepN);
  };
  const firstLost = () =>
    [...lostAt].sort((a, b) => a[1] - b[1])[0]?.[0] ?? null;
  type Later = { s: Shell; act: Act; n: number };
  const later: Later[] = [];
  w.adv = (n, kind, s) => {
    const a = choose(n, kind);
    const act = a === 'shell' && seats().length >= maxShells ? 'return' : a;
    if (UNTOLD.has(kind)) {
      if (act !== 'return' && act !== 'throw') later.push({ s, act, n });
      return 'return';
    }
    return act;
  };
  const other = o.other ?? 0;
  w.aim = (n, s) => {
    if (hash01(seed ^ 0x51ed270b, n) >= other) return [s];
    const tab = seats().filter((x) => x.tab === s.tab && !x.dead);
    const rest = tab.filter((x) => x !== s);
    if (!rest.length) return [s];
    const i = Math.floor(hash01(seed ^ 0x7f4a7c15, n) * (rest.length + 1));
    return i < rest.length ? [rest[i]] : tab;
  };
  const after = () => {
    follow(w, forced);
    noteLost();
    for (let k = 0; k < 100 && later.length; k++) {
      const { s, act, n } = later.shift() as Later;
      if (s.dead) continue;
      if (act === 'shell') {
        if (seats().length >= maxShells || w.deadTabs.has(s.tab)) continue;
        w.step(
          `mk ${s.tab} noOutbox (polled)`,
          () => void w.mkShell(s.tab, SEAT_MODE, 'schedule', false),
        );
      } else {
        const to = w.aim(n, s, 'status', []).filter((x) => x && !x.dead);
        if (!to.length) continue;
        w.step(`${act} ${to.map((x) => x.id).join(',')} (polled)`, () => {
          for (const t of to) w.appCall(t, act as 'close' | 'clear' | 'write');
        });
      }
      follow(w, forced);
      noteLost();
    }
  };
  if (o.anyThrown)
    w.thrownAs = (n) =>
      THROWN[Math.floor(hash01(seed ^ 0x2545f491, n) * THROWN.length)];
  const rf = o.reporterFails ?? 0;
  if (rf > 0) w.reporterFails = (n) => hash01(seed ^ 0x68e31da4, n) < rf;
  const opts = (main: boolean): Opt[] => {
    const out: Opt[] = [];
    const add = (wt: number, what: string, fn: () => void) =>
      out.push([wt, what, fn]);
    const ejects = (s: Shell) => s.connected || !RELAY_EJECTS_CONNECTED;
    if (main)
      for (const t of w.tabs) {
        if (w.deadTabs.has(t)) continue;
        const mine = seats().filter((s) => s.tab === t && !s.dead);
        const room = seats().length < maxShells;
        if (
          mine.every((s) => s.ended) &&
          room &&
          !(o.oneShellPerTab && mine.length > 0)
        )
          add(
            mine.length ? 2 : 6,
            `mk ${t} noOutbox`,
            () => void w.mkShell(t, SEAT_MODE, 'schedule', false),
          );
        else if ((o.besideW ?? 0) > 0 && room)
          add(
            o.besideW ?? 0,
            `mk ${t} noOutbox`,
            () => void w.mkShell(t, SEAT_MODE, 'schedule', false),
          );
        if (mine.length && r() < (o.kill ?? 0.02))
          add(1, `kill ${t}`, () => w.kill(t));
      }
    for (const s of seats()) {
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
        call(4, 'write');
        call(o.closeW ?? 0.6, 'close');
        call(0.4, 'clear');
        call(0.8, 'whenAcked');
        if (s.started) {
          if (ejects(s)) {
            call(o.ejectW ?? 0.4, 'eject');
            call(0.25, 'outdated');
          }
          if (DROP_ANY || !waiting().some((x) => x !== s)) call(0.5, 'drop');
          if (!s.connected && (DROP_ANY || firstLost() === s))
            call(1, 'connect');
        }
      } else {
        call(0.6, 'clear');
        call(0.3, 'whenAcked');
        call(0.3, 'write');
        call(o.endedCloseW ?? 0.2, 'close');
        if ((o.clearAgain ?? 0) > 0 && s.clearedAfter())
          call(o.clearAgain ?? 0, 'clear');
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
      const victim = [...seats()].reverse().find((s) => !s.dead && !s.ended);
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
  return out;
}

/** A shell with no outbox spoke to a lock broker, the lock manager, the old slot or the stored journal. */
const boxedIn = (log: readonly SEv[], g: Group) =>
  log
    .slice(g.from, g.to)
    .find(
      (e) =>
        e.k === 'lreq' ||
        e.k === 'mreq' ||
        e.k === 'del' ||
        (e.k === 'j' && e.w === 0) ||
        (e.k === 'mk' && !e.noOutbox),
    );

function modelView(log: readonly SEv[], g: Group): SeatView {
  const v = emptySeatView();
  const lastStep = (() => {
    for (let i = g.to - 1; i >= g.from; i--) if (log[i].k === 'step') return i;
    return g.from;
  })();
  for (let i = g.from; i < g.to; i++) {
    const e = log[i];
    if (e.k === 'cb' && !UNTOLD.has(e.kind)) {
      const seen = log[i + 1];
      const s = seen && seen.k === 'seen' ? seen.status : '?';
      v.cbs.push(`${e.shell} ${e.kind} ${fmtArgs(e.kind, e.args)} | ${s}`);
    } else if (e.k === 'psettle')
      v.settles.push(`${e.id} ${e.ok ? 'ok' : e.reason}`);
    else if (e.k === 'report') v.reports++;
    else if (e.k === 'probe' && i > lastStep)
      v.probes.push(`${e.shell} ${e.status} ${e.acked}`);
  }
  return v;
}

function plansOf(log: readonly SEv[], g: Group): Plan[] {
  const out: Plan[] = [];
  for (let i = g.from; i < g.to; i++) {
    const e = log[i];
    if (e.k !== 'cb' || UNTOLD.has(e.kind)) continue;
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
      head: `${e.shell} ${e.kind} ${fmtArgs(e.kind, e.args)}`,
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
      readonly dump?: string[];
    };

/** Rounds of microtasks that settle every step of these runs. */
const SETTLE = Number(ENV?.['TS6_SETTLE'] ?? 400);
async function drain(rounds = SETTLE) {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

const KEYS = ['cbs', 'settles', 'reports', 'probes'] as const;
/** Each seat's events in their order; the order across seats inside a step is not compared. */
const byShell = (v: unknown): unknown =>
  Array.isArray(v)
    ? [...(v as string[])]
        .map((x, i) => [x.split(' ')[0], i, x] as const)
        .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1]))
        .map((x) => x[2])
    : v;

/** The seats' timers' jitter rises with every draw, so that of two timers of one backoff set at one fake time the one set first fires first (or, with TS6_DROP_ANY, it is drawn from the run's seed). */
const rising = () => {
  let k = 0;
  return () => 1 - 1 / (++k + 1);
};
let jitter: () => number = rising();
let dumpOf: (gi: number) => string[] = () => [];

async function transcribe(d: Driven, seed = 0): Promise<Outcome> {
  jitter = DROP_ANY ? rngOf((seed ^ 0x9e3779b9) >>> 0) : rising();
  const log = d.w.log;
  const real = new SeatWorld();
  try {
    await real.openRoom(() => drain());
    const groups = groupsOf(d);
    const closedBy = new Set<string>();
    const frozen = new Set<string>();
    const promiseOf = new Map<string, string>();
    for (const e of log)
      if (e.k === 'call' && e.id) promiseOf.set(e.id, e.shell);
    dumpOf = (gi) => {
      const out: string[] = [];
      for (const k of DEBUG?.endsWith(':all')
        ? groups.map((_, i) => i).filter((i) => i <= gi)
        : [gi - 1, gi]) {
        const g = groups[k];
        if (!g) continue;
        out.push(`== model group ${k}: ${g.what}`);
        for (let i = g.from; i < g.to; i++)
          out.push('  ' + JSON.stringify(log[i]));
      }
      out.push(
        '== real, the step before',
        ...real.prevTrace.map((x) => '  ' + x),
      );
      out.push('== real, this step', ...real.trace.map((x) => '  ' + x));
      return out;
    };
    const differ = (
      gi: number,
      key: string,
      model: unknown,
      realV: unknown,
    ): Outcome => ({
      kind: 'differ',
      step: gi,
      what: groups[gi]?.what ?? 'end',
      key,
      model,
      real: realV,
      dump: DEBUG ? dumpOf(gi) : undefined,
    });
    const roomWait = new Set<string>();
    const lastSeen = new Map<string, string>();
    for (let gi = 0; gi < groups.length; gi++) {
      const g = groups[gi];
      real.reset();
      real.setPlans(plansOf(log, g));
      const boxed = boxedIn(log, g);
      if (boxed) return differ(gi, 'calls', [JSON.stringify(boxed)], []);
      const mv = modelView(log, g);
      const stepTo = log.findIndex((x, i) => i > g.from && x.k === 'step');
      const end = stepTo < 0 || stepTo > g.to ? g.to : stepTo;
      for (let i = g.from; i < g.to; i++) {
        const e = log[i];
        if (e.k === 'call' && e.what === 'close') closedBy.add(e.shell);
        else if (e.k === 'call' && e.what === 'write' && closedBy.has(e.shell))
          frozen.add(e.shell);
      }
      for (let i = g.from + 1; i < end; i++) {
        const e = log[i];
        if (e.k === 'mk' && e.via === 'schedule') {
          real.note('> ' + JSON.stringify(e));
          real.mkSeat(e.shell, e.tab);
        } else if (e.k === 'kill') {
          real.note('> ' + JSON.stringify(e));
          real.kill(e.tab);
        } else if (e.k === 'call' && e.via === 'schedule') {
          real.note('> ' + JSON.stringify(e));
          const sh = real.seat(e.shell);
          if (sh.dead) continue;
          switch (e.what) {
            case 'write':
              real.write(sh, e.records);
              break;
            case 'close':
              sh.ref.close();
              break;
            case 'clear':
              real.track(e.id as string, sh.ref.clearOutbox());
              break;
            case 'whenAcked':
              real.track(e.id as string, sh.ref.whenAcked());
              break;
            case 'eject':
            case 'outdated':
              if (
                !real.eject(
                  sh,
                  e.what === 'eject' ? (e.reason ?? 'kicked') : 'schema',
                )
              )
                return {
                  kind: 'cut',
                  rule: 'an eject with no connection on the real side',
                  step: gi,
                };
              break;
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
        }
      }
      await drain();
      real.probe();
      if (real.displaced)
        return {
          kind: 'cut',
          rule: 'the relay displaced a connection of a seat',
          step: gi,
        };
      if (real.otherTimer)
        return {
          kind: 'cut',
          rule: "a reconnect fired another seat's reconnect timer too",
          step: gi,
        };
      const ending = (x: string) => / (closed|ejected) /.test(x + ' ');
      const endedHere = new Set(
        mv.probes
          .filter(
            (x) => ending(x) && !ending(lastSeen.get(x.split(' ')[0]) ?? ''),
          )
          .map((x) => x.split(' ')[0]),
      );
      for (const x of mv.probes) lastSeen.set(x.split(' ')[0], x);
      for (const z of real.seats)
        if (z.echoedInStep && endedHere.has(z.id)) z.ackOutAtEnd = true;
      const owes = (sh: string) =>
        real.seats.find((y) => y.id === sh)?.roomOwes() ?? false;
      const mask = (xs: string[], other: string[], isReal: boolean) =>
        xs.map((x) => {
          const sh = x.split(' ')[0];
          if (frozen.has(sh)) return x.replace(/ (true|false)$/, ' *');
          const o = other.find((y) => y.split(' ')[0] === sh);
          if (!o) return x;
          const [m, r] = isReal ? [o, x] : [x, o];
          return owes(sh) && m.endsWith(' true') && r.endsWith(' false')
            ? x.replace(/ (true|false)$/, ' ~')
            : x;
        });
      const settled = (xs: string[]) =>
        xs.map((x) => {
          const id = x.split(' ')[0];
          return id.startsWith('W') && frozen.has(promiseOf.get(id) ?? '')
            ? id + ' *'
            : x;
        });
      const rs = [...real.view.settles];
      const ms = [...mv.settles];
      const id = (x: string) => x.split(' ')[0];
      for (let i = rs.length - 1; i >= 0; i--)
        if (roomWait.delete(id(rs[i]))) rs.splice(i, 1);
      for (let i = ms.length - 1; i >= 0; i--) {
        const w = id(ms[i]);
        const sh = real.seats.find((z) => z.id === promiseOf.get(w));
        if (!w.startsWith('W') || !ms[i].endsWith(' ok') || !sh?.owedInStep)
          continue;
        ms.splice(i, 1);
        const at = rs.findIndex((x) => id(x) === w);
        if (at >= 0) rs.splice(at, 1);
        else roomWait.add(w);
      }
      const views: Record<(typeof KEYS)[number], [unknown, unknown]> = {
        cbs: [mv.cbs, real.view.cbs],
        settles: [settled(ms), settled(rs)],
        reports: [mv.reports, real.view.reports],
        probes: [
          mask(mv.probes, real.view.probes, false),
          mask(real.view.probes, mv.probes, true),
        ],
      };
      for (const k of KEYS) {
        const a = JSON.stringify(byShell(views[k][0]));
        const b = JSON.stringify(byShell(views[k][1]));
        if (a !== b)
          return differ(
            gi,
            k,
            JSON.parse(a) as unknown,
            JSON.parse(b) as unknown,
          );
      }
    }
    return { kind: 'whole', steps: groups.length };
  } finally {
    real.dispose();
  }
}

const report = (o: Outcome) =>
  o.kind === 'differ'
    ? `differ at step ${o.step} (${o.what}) on ${o.key}\n  model: ${JSON.stringify(o.model)}\n  real:  ${JSON.stringify(o.real)}`
    : o.kind === 'cut'
      ? `cut at step ${o.step}: ${o.rule}`
      : o.kind;

let random: ReturnType<typeof vi.spyOn>;
let warn: ReturnType<typeof vi.spyOn>;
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

// ---- pins: schedules written step by step, the follow-ups taken at once

type Pin = Driven & { tab: string };
function pinWorld(): Pin {
  const w = new SWorld(scfgOf(MUTANT));
  return { w, forced: new Set(), tab: w.tab() };
}
const P = {
  step(p: Pin, what: string, fn: () => void) {
    p.w.step(what, fn);
    follow(p.w, p.forced);
  },
  mk(p: Pin): Shell {
    let s: Shell | null = null;
    P.step(p, `mk ${p.tab} noOutbox`, () => {
      s = p.w.mkShell(p.tab, SEAT_MODE, 'schedule', false);
    });
    return s as unknown as Shell;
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
  /** Several acts of the application in one turn. */
  turn(p: Pin, acts: readonly [Shell, Parameters<SWorld['appCall']>[1]][]) {
    P.step(p, acts.map(([s, a]) => `${a} ${s.id}`).join(', '), () => {
      for (const [s, a] of acts)
        p.w.appCall(s, a, 'schedule', a === 'eject' ? 'kicked' : null);
    });
  },
  /** The application acts at this seat's callbacks of one kind, in order, then returns. */
  at(p: Pin, s: Shell, kind: CbKind, acts: Act[]) {
    const left = [...acts];
    p.w.adv = (_n, k, sh) =>
      sh === s && k === kind && left.length ? (left.shift() as Act) : 'return';
  },
  quiet(p: Pin) {
    p.w.adv = () => 'return';
  },
};

async function outcome(p: Pin): Promise<string> {
  return report(await transcribe(p));
}

describe('TRANSCRIPTION agent seat: the configuration', () => {
  it('a seat of the model is a shell with no outbox: it asks no broker and no manager, deletes nothing, reads and claims nothing of the stored journal', () => {
    const p = pinWorld();
    const s = P.mk(p);
    P.app(p, s, 'write');
    P.app(p, s, 'close');
    const own = p.w.log;
    expect(
      own.some(
        (e) =>
          (e.k === 'lreq' || e.k === 'mreq' || e.k === 'del') &&
          e.shell === s.id,
      ),
    ).toBe(false);
    expect(
      own.some((e) => e.k === 'jopen' && e.shell === s.id && e.w === 0),
    ).toBe(false);
    expect(own.some((e) => e.k === 'j' && e.w === 0)).toBe(false);
    expect(s.memory).toBe(true);
    expect(s.outbox).toBe(false);
  });
});

describe('TRANSCRIPTION agent seat: pinned schedules', () => {
  it('made, a write stored and sent, then closed: compares whole', async () => {
    const p = pinWorld();
    const s = P.mk(p);
    P.app(p, s, 'write');
    P.app(p, s, 'whenAcked');
    P.app(p, s, 'close');
    P.app(p, s, 'whenAcked');
    expect(await outcome(p)).toBe('whole');
  });
  for (const how of ['close', 'eject', 'outdated'] as const)
    it(`live, a write stored, then ended by ${how}; a waiter before and after; a clear after${how === 'close' ? " (rejects 'closed')" : " (resolves at once and clears the seat: acked() false, the waiter after it rejects 'cleared')"}`, async () => {
      const p = pinWorld();
      const s = P.mk(p);
      P.app(p, s, 'write');
      P.app(p, s, 'whenAcked');
      P.app(p, s, how, how === 'eject' ? 'kicked' : undefined);
      P.app(p, s, 'whenAcked');
      P.app(p, s, 'clear');
      P.app(p, s, 'whenAcked');
      expect(await outcome(p)).toBe('whole');
    });
  it("the model's KNOWN DIFFERENCE does not show: a seat closed in the step that made it (its memory load out) resolves its waiter on both sides", async () => {
    const p = pinWorld();
    P.step(p, `mk ${p.tab} noOutbox, close, whenAcked`, () => {
      const s = p.w.mkShell(p.tab, SEAT_MODE, 'schedule', false);
      p.w.appCall(s, 'close');
      p.w.appCall(s, 'whenAcked');
    });
    const s = p.w.shells.at(-1) as Shell;
    P.app(p, s, 'whenAcked');
    expect(
      p.w.log
        .filter((e) => e.k === 'psettle')
        .map((e) => e.k === 'psettle' && e.ok),
    ).toEqual([true, true]);
    expect(await outcome(p)).toBe('whole');
  });
  it('two memory journals answer in the order their calls were made: B and C write in one turn; B writes again in its send callback, C closes B in its own; B never sends its second write', async () => {
    const p = pinWorld();
    const b = P.mk(p);
    const c = P.mk(p);
    let wrote = false;
    p.w.adv = (_n, kind, sh) => {
      if (kind !== 'send') return 'return';
      if (sh === b && !wrote) return ((wrote = true), 'write');
      return sh === c ? 'close' : 'return';
    };
    p.w.aim = (_n, sh) => (sh === c ? [b] : [sh]);
    P.turn(p, [
      [b, 'write'],
      [c, 'write'],
    ]);
    P.quiet(p);
    const sends = p.w.log.filter(
      (e) => e.k === 'cb' && e.kind === 'send' && e.shell === b.id,
    );
    expect(sends.length).toBe(1);
    expect(await outcome(p)).toBe('whole');
  });
  for (const end of ['close', 'eject', 'outdated', 'clear then close'] as const)
    it(`a write and ${end === 'clear then close' ? 'a clear, then a close' : `an ending by ${end}`} in one turn: the write of the closing turn is handed to the memory journal and nobody is told it stored; acked() false, the waiters reject`, async () => {
      const p = pinWorld();
      const s = P.mk(p);
      P.app(p, s, 'whenAcked');
      const acts: [Shell, Parameters<SWorld['appCall']>[1]][] =
        end === 'clear then close'
          ? [
              [s, 'write'],
              [s, 'whenAcked'],
              [s, 'clear'],
              [s, 'close'],
            ]
          : [
              [s, 'write'],
              [s, 'whenAcked'],
              [s, end],
            ];
      P.turn(p, acts);
      P.app(p, s, 'whenAcked');
      expect(s.ackedNow()).toBe(false);
      expect(
        p.w.log.some(
          (e) => e.k === 'cb' && e.kind === 'send' && e.shell === s.id,
        ),
      ).toBe(false);
      expect(await outcome(p)).toBe('whole');
    });
  for (const kind of ['transport', 'send'] as const)
    it(`a throw at the ${kind === 'transport' ? 'transport factory' : "transport's send"}: reported once, the connection lost (reconnecting), the seat connects again when the schedule says`, async () => {
      const p = pinWorld();
      const s = P.mk(p);
      P.at(p, s, kind, ['throw']);
      if (kind === 'transport') {
        P.app(p, s, 'drop');
        P.app(p, s, 'connect');
      } else P.app(p, s, 'write');
      P.quiet(p);
      expect(s.status).toBe('reconnecting');
      P.app(p, s, 'connect');
      P.app(p, s, 'write');
      P.app(p, s, 'whenAcked');
      P.app(p, s, 'close');
      expect(p.w.log.filter((e) => e.k === 'report').length).toBe(1);
      expect(await outcome(p)).toBe('whole');
    });
  it('a throw at the eject callback: reported once, nothing else changes', async () => {
    const p = pinWorld();
    const s = P.mk(p);
    P.app(p, s, 'write');
    P.at(p, s, 'eject', ['throw']);
    P.app(p, s, 'eject', 'kicked');
    P.quiet(p);
    P.app(p, s, 'whenAcked');
    expect(p.w.log.filter((e) => e.k === 'report').length).toBe(1);
    expect(await outcome(p)).toBe('whole');
  });
  for (const [kind, act] of [
    ['transport', 'close'],
    ['transport', 'clear'],
    ['send', 'close'],
    ['send', 'clear'],
    ['eject', 'close'],
  ] as const)
    it(`a ${act} at the ${kind} callback ends the seat inside that callback; nothing more is sent or told`, async () => {
      const p = pinWorld();
      const s = P.mk(p);
      if (kind !== 'transport') P.app(p, s, 'whenAcked');
      P.at(p, s, kind, [act]);
      if (kind === 'transport') {
        P.app(p, s, 'drop');
        P.app(p, s, 'connect');
      } else if (kind === 'send') P.app(p, s, 'write');
      else P.app(p, s, 'eject', 'kicked');
      P.quiet(p);
      P.app(p, s, 'write');
      P.app(p, s, 'whenAcked');
      expect(s.ended).not.toBeNull();
      expect(await outcome(p)).toBe('whole');
    });
});

describe('TRANSCRIPTION agent seat: three regressions', () => {
  it("a seat cleared while running ends closed 'cleared' and tells its eject callback 'cleared', reading 'closed' there, once its clear has resolved (a regression: it told nothing)", async () => {
    const p = pinWorld();
    const s = P.mk(p);
    P.app(p, s, 'write');
    P.app(p, s, 'clear');
    P.app(p, s, 'whenAcked');
    const cb = p.w.log.filter(
      (e) => e.k === 'cb' && e.kind === 'eject' && e.shell === s.id,
    );
    expect(cb.map((e) => e.k === 'cb' && e.args[0])).toEqual(['cleared']);
    expect(await outcome(p)).toBe('whole');
  });
  it("inside its eject callback a seat reads the ending's status, 'ejected', not the one it had before (a regression: it read 'live')", async () => {
    const p = pinWorld();
    const s = P.mk(p);
    P.app(p, s, 'write');
    P.app(p, s, 'eject', 'kicked');
    const seen = p.w.log.find(
      (e, i, xs) =>
        e.k === 'seen' &&
        xs[i - 1]?.k === 'cb' &&
        (xs[i - 1] as { kind: string }).kind === 'eject',
    );
    expect(seen && seen.k === 'seen' ? seen.status : null).toBe('ejected');
    expect(await outcome(p)).toBe('whole');
  });
  it("a clear after an eject of a seat resolves at once and clears it: acked() false, a waiter after it rejects 'cleared'; after a close a clear rejects 'closed' (a regression of the model: its shell over memory rejected 'closed')", async () => {
    const p = pinWorld();
    const s = P.mk(p);
    P.app(p, s, 'write');
    P.app(p, s, 'eject', 'kicked');
    P.app(p, s, 'clear');
    P.app(p, s, 'whenAcked');
    P.app(p, s, 'close');
    P.app(p, s, 'clear');
    const settled = p.w.log.flatMap((e) =>
      e.k === 'psettle' ? [`${e.id} ${e.ok ? 'ok' : e.reason}`] : [],
    );
    expect(settled).toEqual(['C1 ok', 'W2 cleared', 'C3 closed']);
    expect(await outcome(p)).toBe('whole');
  });
});

// ---- the sweeps: the model spec's names, counts, seeds and options, re-declared (the size trigger off);
// every shell the driver makes has no outbox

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
  | 'line'
  | 'nobox';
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
  nobox: 120,
};
const sweepOpts = (
  name: SweepName,
  seed: number,
): { cfg: Partial<SCfg>; o: RunOpts } => {
  const trigger = null;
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
          noOutbox: 0.3,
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
          noOutbox: 0.25,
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
    case 'nobox':
      return {
        cfg: { journal },
        o: {
          ...common,
          tabs: 1 + (seed % 2),
          modes: ['queue', 'ephemeral'],
          noOutbox: 0.7,
          maxShells: 12,
          adv: 0.4,
          acts: ['throw', 'close', 'clear', 'clear', 'write', 'shell', 'shell'],
          besideW: 1.5,
          ejectW: 1,
          closeW: 0.4,
          endedCloseW: 0.1,
          clearAgain: 3,
          transportClear: 0.1,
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
  nobox: 80000,
};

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
  cut: Map<string, { n: number; first: number }>;
  differ: Map<string, { n: number; seeds: number[]; first: string }>;
  differing: { readonly run: string; readonly line: string }[];
};
async function sweepRun(name: SweepName, seeds: number): Promise<Tally> {
  const t: Tally = {
    runs: 0,
    whole: 0,
    cut: new Map(),
    differ: new Map(),
    differing: [],
  };
  const verdicts: string[] = [];
  const word = (x: Outcome) =>
    x.kind === 'whole'
      ? 'whole'
      : x.kind === 'cut'
        ? `cut at ${x.step}: ${x.rule}`
        : `differ at ${x.step} on ${x.key}`;
  for (let k = 0; k < seeds; k++) {
    const seed = SEED_BASE[name] + k;
    const { cfg, o } = sweepOpts(name, seed);
    const run = `${name}:${seed}`;
    const out = await transcribe(drive(scfgOf(MUTANT, cfg), seed, o), seed);
    verdicts.push(`${run} ${word(out)}`);
    if (out.kind === 'differ')
      t.differing.push({
        run,
        line: `${run} at step ${out.step} on ${out.key}`,
      });
    t.runs++;
    if (out.kind === 'whole') t.whole++;
    else if (out.kind === 'cut') {
      const c = t.cut.get(out.rule);
      if (c) c.n++;
      else t.cut.set(out.rule, { n: 1, first: seed });
    } else {
      const sh = shapeOf(out);
      const cur = t.differ.get(sh);
      if (cur) {
        cur.n++;
        cur.seeds.push(seed);
      } else
        t.differ.set(sh, {
          n: 1,
          seeds: [seed],
          first: `seed ${seed}: ${report(out)}`,
        });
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
const tallyText = (name: string, t: Tally) =>
  [
    `SWEEP ${name}: ${t.runs} runs, ${t.whole} whole, ${[...t.cut.values()].reduce((a, b) => a + b.n, 0)} cut, ${t.differing.length} differ`,
    ...[...t.cut].map(
      ([r, v]) => `  cut ${v.n}: ${r} (first: seed ${v.first})`,
    ),
    ...[...t.differ]
      .sort((a, b) => b[1].n - a[1].n)
      .map(
        ([s, v]) =>
          `  differ ${v.n}: ${s}\n    seeds ${v.seeds.join(',')}\n    ${v.first.replace(/\n/g, '\n    ')}`,
      ),
  ].join('\n');

describe.skipIf(!DEBUG)('TRANSCRIPTION agent seat: one run read', () => {
  it('prints the differing step of one run, both sides', async () => {
    const [name, seed] = (DEBUG ?? '').split(':') as [SweepName, string];
    const { cfg, o } = sweepOpts(name, Number(seed));
    const d = drive(scfgOf(MUTANT, cfg), Number(seed), o);
    const out = await transcribe(d, Number(seed));
    const dump =
      out.kind === 'differ'
        ? (out.dump ?? [])
        : out.kind === 'cut'
          ? dumpOf(out.step)
          : [];
    expect([report(out), ...dump].join('\n')).toBe('');
  });
});

describe('TRANSCRIPTION agent seat: the sweeps (long)', () => {
  for (const name of Object.keys(SWEEP_SEEDS) as SweepName[])
    it.skipIf(!!ONLY && ONLY !== name)(
      `${name}: every run compares whole or is cut by a stated rule; none differs`,
      async () => {
        const t = await sweepRun(name, LIMIT || SWEEP_SEEDS[name]);
        if (TALLY) expect(tallyText(name, t)).toBe('');
        const cut = [...t.cut.values()].reduce((a, b) => a + b.n, 0);
        const read = [...t.differ.values()].reduce((a, b) => a + b.n, 0);
        expect(t.whole + cut + read).toBe(t.runs);
        const left = t.differing;
        expect(left.length).toBe(read);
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
