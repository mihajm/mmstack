/**
 * May a room drop what it keeps of an origin? A model of the rule in its own terms: it imports
 * nothing of the relay or the client.
 *
 * One room and one origin `a`, whose records are the ones in question. `b` replaces what is live at
 * a path (it cites it); `c` saw a live write of `a` some time ago and sends a write that cites it
 * late. A stamp of `a` is its version: stamps rise with versions, and no rule here compares the
 * stamps of two origins.
 *
 * Not in the model: stamps across origins, epochs, seeds and what they park, migrations, two
 * connections of one origin, a relay that restarts, the client's own check of a cite, deletes and
 * clears, more than one collected origin, what the room shows.
 */

export type Config = {
  readonly paths: number;
  /** How many writes `a` makes at most. */
  readonly versions: number;
  /** How many cuts a history has at most. */
  readonly cuts: number;
  /** The limit, in generations. */
  readonly N: number;
  readonly collector: boolean;
  readonly drop: 'both' | 'receipts' | 'number';
  readonly needsAge: boolean;
  readonly needsNoTrace: boolean;
  /** Does the client expire what is pending when it was away past the floor? */
  readonly clientRule: boolean;
  readonly clientPassing: boolean;
  readonly relayThinksPassing: boolean;
  /** What the client compares with the floor: the generation it holds, or the write's own. */
  readonly expireBy: 'authored' | 'held';
  /** All that is pending once one write was sent and has no answer, each such write, or always all. */
  readonly expires: 'all or nothing' | 'per write' | 'always';
  /** A number with no receipts goes once the seed has no trace of its origin. */
  readonly dropOrphanNumber: boolean;
  /** A dot below its origin's first stamp of the generation is answered by the extent alone. */
  readonly citeFix: boolean;
  readonly floor: 'at a drop' | 'at every cut' | 'never' | 'a generation early';
  readonly doorTakesOldFrames: boolean;
  readonly ruleLte: boolean;
  /** The client forgets at a reconnect what it sent before. */
  readonly sentPerConnection: boolean;
};

export const DESIGN: Omit<Config, 'paths' | 'versions' | 'cuts'> = {
  N: 1,
  collector: true,
  drop: 'both',
  needsAge: true,
  needsNoTrace: true,
  clientRule: true,
  clientPassing: true,
  relayThinksPassing: true,
  expireBy: 'held',
  expires: 'all or nothing',
  dropOrphanNumber: false,
  citeFix: true,
  floor: 'at a drop',
  doorTakesOldFrames: false,
  ruleLte: false,
  sentPerConnection: false,
};

type Write = {
  v: number;
  p: number;
  bind: number;
  held: number;
  out?: boolean;
}; // out: sent, and no answer read

type State = {
  // the room
  n: number; // generation index
  floor: number;
  replayBase: number;
  rng: number[]; // versions of `a` admitted in this generation
  rc: number[] | null; // receipts of `a`; null: the room has no entry
  pre: number; // the number record of `a`; 0: no entry
  refused: number[]; // versions of `a` refused with a kept verdict in this generation
  // generation of `a`'s latest admission as the room knows it, -1 if none. Written only at a cut,
  // from the versions admitted in the generation the cut closes.
  lastAdmitted: number;
  sib: number[]; // per path, `a`'s kept write there (0: none)
  water: number[]; // per path, the highest write of `a` a later write cited (0: none)
  extent: number[]; // per path, `a`'s write in the seed of this generation (0: none)
  // what the model knows and the room may have forgotten
  ever: number[]; // every version of `a` the room admitted
  claim: number; // the highest number record of `a` handed out at a cut
  admittedIn: number; // the generation of `a`'s latest admission, whatever the room recorded
  // the late citer
  cite: { p: number; v: number } | null;
  // the client of `a`
  alive: boolean;
  connected: boolean;
  installed: number; // the generation the client holds
  count: number; // versions made
  pending: Write[];
  sent: number; // highest version sent on this connection
  // what the room sent on this connection that the client has not read yet, oldest first: answers to
  // its writes, and the welcome of each cut that happened while it was connected
  answers: Sent[];
};

const each = <T>(paths: number, f: (p: number) => T): T[] =>
  Array.from({ length: paths }, (_, p) => f(p));

const start = (paths: number): State => ({
  n: 0,
  floor: 0,
  replayBase: 0,
  rng: [],
  rc: null,
  pre: 0,
  refused: [],
  lastAdmitted: -1,
  sib: each(paths, () => 0),
  water: each(paths, () => 0),
  extent: each(paths, () => 0),
  ever: [],
  claim: 0,
  admittedIn: -1,
  cite: null,
  alive: true,
  connected: true,
  installed: 0,
  count: 0,
  pending: [],
  sent: 0,
  answers: [],
});

const top = (xs: readonly number[]) => (xs.length ? Math.max(...xs) : 0);
const low = (xs: readonly number[]) => (xs.length ? Math.min(...xs) : 0);
// `answers` holds welcomes made once and never written to
const clone = (s: State): State => ({
  ...s,
  rng: [...s.rng],
  rc: s.rc && [...s.rc],
  refused: [...s.refused],
  sib: [...s.sib],
  water: [...s.water],
  extent: [...s.extent],
  ever: [...s.ever],
  pending: s.pending.map((w) => ({ ...w })),
  answers: [...s.answers],
});

/** The stamp of `a` at or below which the room admits nothing new. */
const bound = (s: State) => Math.max(s.pre, top(s.rng));

/** Collection at one path: a replaced write and a cite mark go once nothing at or below them can come. */
function settle(s: State, p: number) {
  const b = bound(s);
  if (s.sib[p] && s.water[p] && s.sib[p] <= s.water[p] && s.sib[p] <= b)
    s.sib[p] = 0;
  if (s.water[p] && s.water[p] <= b) s.water[p] = 0;
}

const live = (s: State, p: number) => (s.sib[p] > s.water[p] ? s.sib[p] : 0);

/** The room's cite check for a dot of `a`. */
function admitsCite(s: State, p: number, v: number, cfg: Config): boolean {
  const byExtent = s.extent[p] > 0 && v <= s.extent[p];
  if (s.pre && v <= s.pre) return byExtent;
  const first = low(s.rng);
  if (cfg.citeFix && first && v < first) return byExtent;
  if (byExtent) return true;
  if (s.sib[p] && v <= s.sib[p]) return true;
  if (s.water[p] && v <= s.water[p]) return true;
  const done = top(s.rng);
  if (!done || v > done) return false;
  return !!first && first <= v;
}

/** What a cite of a dot of `a` should be answered, from what the model knows. */
const citeOracle = (s: State, p: number, v: number) =>
  s.rng.includes(v) || (s.extent[p] > 0 && v <= s.extent[p]);

type Step = { label: string; to: State; faults: string[]; notes: string[] };

type Answer = 'admitted' | 'duplicate' | 'order' | 'citation';

/** What a snapshot welcome says of `a`, as of the moment the room made it. */
type Welcome = {
  n: number;
  floor: number;
  replayBase: number;
  rng: number[];
  rc: number[] | null;
  pre: number;
  admittedIn: number;
};
type Sent = { v: number; answer: Answer; had: boolean } | { welcome: Welcome };

const welcomeOf = (s: State): Welcome => ({
  n: s.n,
  floor: s.floor,
  replayBase: s.replayBase,
  rng: [...s.rng],
  rc: s.rc && [...s.rc],
  pre: s.pre,
  admittedIn: s.admittedIn,
});

/** The client reads the next thing the room sent: an answer, or the welcome of a cut. */
function hear(
  s: State,
  cfg: Config,
  faults: string[],
  notes: string[],
  at = 0,
) {
  const [got] = s.answers.splice(at, 1);
  if (!got) return;
  if ('welcome' in got) return install(s, got.welcome, cfg, faults, notes);
  const taken = got.answer === 'admitted' || got.answer === 'duplicate';
  if (!taken && got.had) faults.push(`S2 answered ${got.answer}, was taken`);
  if (taken && !s.ever.includes(got.v))
    faults.push('S2 answered taken, never taken');
  s.pending = s.pending.filter((x) => x.v !== got.v);
}

/** The room's door for a write of `a`. */
function door(
  s: State,
  w: Write,
  gateRefuses: boolean,
  faults: string[],
): Answer {
  const v = w.v;
  if (s.rng.includes(v) || (s.rc?.includes(v) ?? false)) return 'duplicate';
  if (s.refused.includes(v)) return 'citation';
  if (s.rng.length && v < top(s.rng)) return 'order';
  const last = bound(s);
  if (last && v <= last) return 'order';
  // the gate judges a write against the room as it is now: the same write can be refused in one
  // generation and allowed in a later one
  if (gateRefuses) {
    s.refused.push(v);
    return 'citation';
  }
  if (s.ever.includes(v)) faults.push('S1 a version is applied twice');
  if (v <= s.claim) faults.push('S3 a version is applied at or below a claim');
  // the same from the history alone: `claim` is made from the number under test
  if (v < top(s.ever))
    faults.push('S3 a version is applied below an earlier admission');
  s.rng.push(v);
  s.rc = [...(s.rc ?? []), v];
  s.ever.push(v);
  s.admittedIn = s.n;
  if (v > s.sib[w.p]) s.sib[w.p] = v;
  settle(s, w.p);
  return 'admitted';
}

/** A snapshot welcome at the client of `a`: what happens to each pending write. */
function install(
  s: State,
  w0: Welcome,
  cfg: Config,
  faults: string[],
  notes: string[],
) {
  const keep: Write[] = [];
  const last = Math.max(w0.pre, top(w0.rng));
  const unanswered = s.pending.some((w) =>
    cfg.sentPerConnection ? w.v <= s.sent : w.out,
  );
  for (const w of [...s.pending].sort((x, y) => x.v - y.v)) {
    const had = s.ever.includes(w.v);
    if (w0.rc?.includes(w.v)) {
      if (!had) faults.push('S2 told taken, never taken');
      continue;
    }
    // the generation the client held its writes in last is the one it has installed
    const since = cfg.expireBy === 'held' ? s.installed : w.bind;
    if (
      cfg.clientRule &&
      cfg.clientPassing &&
      (cfg.ruleLte ? since <= w0.floor : since < w0.floor) &&
      w0.rc === null &&
      (cfg.expires !== 'per write' || w.out) &&
      (cfg.expires !== 'all or nothing' || unanswered)
    ) {
      // from the history alone: only a client that last installed more than N cuts ago may lose a write
      if (!(s.installed < w0.n - cfg.N))
        faults.push('X expired, the client was away for N cuts or fewer');
      notes.push(had ? 'expired, and the room has it' : 'expired, never taken');
      if (had && !(w0.admittedIn < w0.n - cfg.N))
        faults.push('P5 expired a taken write inside the limit');
      continue;
    }
    if (
      cfg.expires === 'all or nothing' &&
      cfg.clientPassing &&
      since < w0.floor &&
      w0.rc === null
    )
      notes.push('kept, though away for long');
    if ((w0.rng.length && w.v < top(w0.rng)) || (last && w.v <= last)) {
      if (had) faults.push('S2 told refused, was taken');
      continue;
    }
    if (w.bind < w0.replayBase) {
      if (had) faults.push('S2 told discarded, was taken');
      continue;
    }
    keep.push({ ...w, held: w0.n });
  }
  s.pending = keep;
  s.installed = w0.n;
  s.sent = 0;
}

type Cut = 'replay' | 'discard' | 'discard to an older document';

function cut(
  s: State,
  cfg: Config,
  kind: Cut,
  faults: string[],
  notes: string[],
) {
  const { paths } = cfg;
  // a rollback may seed a document that still shows a write of `a` the room once admitted
  const older = each(paths, (p) => (p === 0 ? top(s.ever) : 0));
  const entering =
    kind === 'replay'
      ? each(paths, (p) => live(s, p))
      : kind === 'discard'
        ? each(paths, () => 0)
        : older;
  const number = Math.max(bound(s), ...entering);
  if (s.rng.length) s.lastAdmitted = s.n;
  s.sib = entering;
  s.water = each(paths, () => 0);
  s.extent = [...entering];
  s.rng = [];
  s.refused = [];
  s.n += 1;
  if (kind !== 'replay') s.replayBase = s.n;
  s.pre = number;
  s.claim = Math.max(s.claim, number);
  if (cfg.collector) {
    const clean = !cfg.needsNoTrace || s.sib.every((x) => x === 0);
    const old = !cfg.needsAge || s.lastAdmitted < s.n - cfg.N;
    let droppedNow = false;
    if (cfg.relayThinksPassing && s.rc !== null && old && clean) {
      droppedNow = true;
      if (cfg.drop !== 'number') s.rc = null;
      if (cfg.drop !== 'receipts') s.pre = 0;
      notes.push('dropped');
    }
    if (
      cfg.dropOrphanNumber &&
      s.rc === null &&
      s.pre !== 0 &&
      s.sib.every((x) => x === 0)
    ) {
      s.pre = 0;
      notes.push('a number with no receipts dropped');
    }
    if (cfg.floor !== 'never' && (cfg.floor === 'at every cut' || droppedNow))
      s.floor = Math.max(
        s.floor,
        s.n - cfg.N + (cfg.floor === 'a generation early' ? 1 : 0),
      );
  }
  // the cut's welcome goes to a connected client behind the answers already on their way
  if (s.alive && s.connected) s.answers.push({ welcome: welcomeOf(s) });
}

function steps(s0: State, cfg: Config): Step[] {
  const out: Step[] = [];
  const go = (
    label: string,
    f: (s: State, faults: string[], notes: string[]) => void,
  ) => {
    const s = clone(s0);
    const faults: string[] = [];
    const notes: string[] = [];
    f(s, faults, notes);
    out.push({ label, to: s, faults, notes });
  };

  if (s0.alive && s0.count < cfg.versions)
    for (let p = 0; p < cfg.paths; p++)
      go(`write ${s0.count + 1} at ${p}`, (s) => {
        s.count += 1;
        s.pending.push({ v: s.count, p, bind: s.installed, held: s.installed });
      });

  const next = [...s0.pending]
    .filter((w) => w.v > s0.sent)
    .sort((x, y) => x.v - y.v)[0];
  // the door takes a write only under the generation it is in: sent under an older one it is refused
  // 'generation' and stays pending, which changes nothing here
  if (
    s0.alive &&
    s0.connected &&
    (cfg.doorTakesOldFrames || s0.installed === s0.n) &&
    next
  )
    for (const gateRefuses of [false, true])
      go(
        `send ${next.v}${gateRefuses ? ' (the gate would refuse it)' : ''}`,
        (s, faults, notes) => {
          const w = s.pending.find((x) => x.v === next.v) as Write;
          const had = s.ever.includes(w.v);
          const answer = door(s, w, gateRefuses, faults);
          notes.push(answer);
          s.sent = w.v;
          w.out = true;
          s.answers.push({ v: w.v, answer, had });
        },
      );
  if (s0.alive && s0.connected && s0.answers.length)
    go(
      'welcome' in s0.answers[0]
        ? 'read the welcome of a cut'
        : `hear the answer for ${s0.answers[0].v}`,
      (s, faults, notes) => hear(s, cfg, faults, notes),
    );
  // a refusal that stands for nothing stored is sent at once, ahead of what waits for storage
  s0.answers.forEach((x, at) => {
    if (
      at > 0 &&
      !('welcome' in x) &&
      x.answer === 'order' &&
      s0.alive &&
      s0.connected
    )
      go(`hear the answer for ${x.v} ahead of its turn`, (s, faults, notes) =>
        hear(s, cfg, faults, notes, at),
      );
  });

  if (s0.alive && s0.connected)
    go('disconnect', (s) => {
      s.connected = false;
      s.answers = [];
    });
  if (s0.alive && !s0.connected)
    for (const snapshot of s0.installed === s0.n ? [false, true] : [true])
      go(
        snapshot ? 'rejoin, answered with a snapshot' : 'rejoin',
        (s, faults, notes) => {
          s.connected = true;
          s.sent = 0;
          if (snapshot) install(s, welcomeOf(s), cfg, faults, notes);
        },
      );
  if (s0.alive && cfg.clientPassing)
    go('the page is gone', (s) => {
      s.alive = false;
      s.connected = false;
      s.pending = [];
      s.answers = [];
    });

  for (let p = 0; p < cfg.paths; p++) {
    if (live(s0, p))
      go(`b replaces at ${p}`, (s) => {
        s.water[p] = Math.max(s.water[p], s.sib[p]);
        settle(s, p);
      });
    if (live(s0, p) && !s0.cite)
      go(
        `c sees ${live(s0, p)} at ${p}`,
        (s) => void (s.cite = { p, v: live(s, p) }),
      );
  }
  if (s0.cite)
    go('c sends its cite', (s, faults, notes) => {
      const { p, v } = s.cite as { p: number; v: number };
      const ok = admitsCite(s, p, v, cfg);
      if (ok !== citeOracle(s, p, v))
        faults.push(
          ok
            ? 'CITE admitted, the dot was dropped at a cut'
            : 'CITE refused, the room covers the dot',
        );
      notes.push(ok ? 'cite admitted' : 'cite refused');
      s.cite = null;
      if (ok) {
        s.water[p] = Math.max(s.water[p], v);
        settle(s, p);
      }
    });

  if (s0.n < cfg.cuts) {
    go('cut', (s, faults, notes) => cut(s, cfg, 'replay', faults, notes));
    go('cut that discards', (s, faults, notes) =>
      cut(s, cfg, 'discard', faults, notes),
    );
    if (s0.ever.length)
      go('cut that discards, to an older document', (s, faults, notes) =>
        cut(s, cfg, 'discard to an older document', faults, notes),
      );
  }
  return out;
}

type Result = {
  states: number;
  faults: Map<string, { count: number; trace: string[] }>;
  notes: Map<string, number>;
  stuck: number;
  entriesAfterLongAbsence: number;
};

export const kindOf = (fault: string): string => fault.split(' ')[0];

/**
 * Every reachable state, breadth first, with the shortest history to each kind of fault. With
 * `until` it stops once every kind of fault named there was seen.
 */
export function explore(
  cfg: Config,
  until?: readonly string[],
  cap = 4_000_000,
): Result & { capped: boolean } {
  const key = (s: State) => JSON.stringify(Object.values(s));
  const first = start(cfg.paths);
  const ids = new Map<string, number>([[key(first), 0]]);
  const from: number[] = [-1];
  const how: string[] = [''];
  let layer: [State, number][] = [[first, 0]];
  const faults = new Map<string, { count: number; trace: string[] }>();
  const notes = new Map<string, number>();
  let stuck = 0;
  let entriesAfterLongAbsence = 0;
  let capped = false;
  const said = (t: Step) =>
    `${t.label}${t.notes.length ? ` -> ${t.notes.join(', ')}` : ''}`;
  const traceTo = (id: number, last: string): string[] => {
    const path = [last];
    for (let at = id; from[at] >= 0; at = from[at]) path.push(how[at]);
    return path.reverse();
  };
  const shown = (): boolean => {
    if (!until?.length) return false;
    const kinds = new Set([...faults.keys()].map(kindOf));
    return until.every((k) => kinds.has(k));
  };
  while (layer.length && !capped && !shown()) {
    const nextLayer: [State, number][] = [];
    for (const [s, id] of layer) {
      const all = steps(s, cfg);
      // the generation a client held a pending write in last is the generation it has installed:
      // the client rule needs no number per write
      if (s.pending.some((w) => w.held !== s.installed)) {
        const f =
          'HELD a pending write is held in another generation than the installed one';
        const had = faults.get(f);
        if (had) had.count++;
        else faults.set(f, { count: 1, trace: traceTo(id, '(this state)') });
      }
      // nothing waits for ever: a connected client that holds a write can send it or read its answer
      if (
        s.alive &&
        s.connected &&
        s.pending.length &&
        !all.some(
          (t) =>
            t.label.startsWith('send') ||
            t.label.startsWith('hear') ||
            t.label.startsWith('read'),
        )
      )
        stuck++;
      // what accumulates: with the collector whole, an entry of a passing origin outlives the limit
      // only through a trace in the seed
      if (
        cfg.collector &&
        cfg.relayThinksPassing &&
        (s.rc !== null || s.pre !== 0) &&
        s.rng.length === 0 &&
        s.admittedIn < s.n - cfg.N &&
        s.sib.every((x) => x === 0) &&
        s.extent.every((x) => x === 0) &&
        s.n > 0
      )
        entriesAfterLongAbsence++;
      for (const t of all) {
        for (const f of t.faults) {
          const had = faults.get(f);
          if (had) had.count++;
          else faults.set(f, { count: 1, trace: traceTo(id, said(t)) });
        }
        for (const note of t.notes) notes.set(note, (notes.get(note) ?? 0) + 1);
        const tk = key(t.to);
        if (!ids.has(tk)) {
          const next = from.length;
          ids.set(tk, next);
          from.push(id);
          how.push(said(t));
          nextLayer.push([t.to, next]);
        }
      }
      if (from.length > cap) {
        capped = true;
        break;
      }
    }
    layer = nextLayer;
  }
  return {
    states: from.length,
    faults,
    notes,
    stuck,
    entriesAfterLongAbsence,
    capped,
  };
}

export type Setting = {
  readonly name: string;
  readonly change: Partial<Config>;
  /** The kinds of fault it must show; none for a sound one. */
  readonly expect: readonly string[];
};

export const SOUND: readonly Setting[] = [
  { name: 'the design, N=1', change: {}, expect: [] },
  { name: 'the design, N=2', change: { N: 2 }, expect: [] },
  { name: 'the design, N=3', change: { N: 3 }, expect: [] },
  {
    name: 'no collector, cites as before',
    change: { collector: false, citeFix: false },
    expect: [],
  },
  { name: 'no collector', change: { collector: false }, expect: [] },
  {
    name: 'a saved origin, never collected',
    change: { clientPassing: false, relayThinksPassing: false },
    expect: [],
  },
  {
    name: 'a passing client the room keeps',
    change: { relayThinksPassing: false },
    expect: [],
  },
  {
    name: 'receipts dropped alone, the number kept',
    change: { drop: 'receipts' },
    expect: [],
  },
  {
    name: 'no trace condition',
    change: { needsNoTrace: false },
    expect: [],
  },
  // sound only here: a relay set back to an older state is not modeled, and there it takes a write twice
  {
    name: 'a number with no receipts goes with its trace',
    change: { dropOrphanNumber: true },
    expect: [],
  },
  {
    name: 'the floor rises at every cut',
    change: { floor: 'at every cut' },
    expect: [],
  },
  {
    name: 'all that is pending expires, sent or not',
    change: { expires: 'always' },
    expect: [],
  },
  // what is wrong with it is the row a kept field was set in, and no value is modeled here
  {
    name: 'only what was sent expires',
    change: { expires: 'per write' },
    expect: [],
  },
];

/**
 * S1: a version is applied twice. S2: a writer is told something false. S3: a version is applied at
 * or below a stamp the room handed out. X: a write expires at a client that was away for N cuts or
 * fewer. CITE: a cite is answered against what the room admitted.
 */
export const WRONG: readonly Setting[] = [
  {
    name: 'the floor never rises',
    change: { floor: 'never' },
    expect: ['S1'],
  },
  {
    name: 'the floor a generation early',
    change: { floor: 'a generation early' },
    expect: ['X'],
  },
  {
    name: 'cites as before, N=1',
    change: { citeFix: false },
    expect: ['CITE'],
  },
  {
    name: 'cites as before, N=2',
    change: { citeFix: false, N: 2 },
    expect: ['CITE'],
  },
  {
    name: 'the number dropped alone',
    change: { drop: 'number' },
    expect: ['S3'],
  },
  {
    name: 'the client compares the generation a write was authored in',
    change: { expireBy: 'authored' },
    expect: ['X'],
  },
  {
    name: 'dropped at every cut',
    change: { needsAge: false, needsNoTrace: false },
    expect: ['S1', 'S3'],
  },
  {
    name: 'no age condition',
    change: { needsAge: false },
    expect: ['S1', 'S3'],
  },
  {
    name: 'no client rule',
    change: { clientRule: false },
    expect: ['S1', 'S3'],
  },
  {
    name: 'the client forgets at a reconnect what it sent',
    change: { sentPerConnection: true },
    expect: ['S1', 'S2', 'S3'],
  },
  {
    name: 'the door takes a frame of an older generation, N=1',
    change: { doorTakesOldFrames: true },
    expect: ['S1'],
  },
  {
    name: 'the door takes a frame of an older generation, N=2',
    change: { doorTakesOldFrames: true, N: 2 },
    expect: ['S1'],
  },
  {
    name: 'the client rule with <= for <',
    change: { ruleLte: true },
    expect: ['X'],
  },
];
