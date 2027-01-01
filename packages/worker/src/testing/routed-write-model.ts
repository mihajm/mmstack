// A pure model of a routed write between a replica and its owner: who posts what and when, what
// the owner answers, and what a replica does with the answer. No store and no signals: a document
// is the set of writes whose effect it shows. `explore` visits every state inside its bounds.
// `REPAIRED` is the rule set the package follows; every other value of a switch is a way to break
// one rule alone, and `BEFORE` is the package as it was.

export type Rules = {
  /** `live`: a new write is posted only while the replica is live; `connected`: also while it joins. */
  readonly send: 'live' | 'connected';
  /** What a handled checkpoint posts: the writes never posted, or every buffered write again. */
  readonly resend: 'unposted' | 'all';
  /** `perWrite`: one answer for each write, for what the owner holds. `echo`: the relayed envelope. */
  readonly answer: 'perWrite' | 'echo';
  readonly relay: 'taken' | 'all';
  readonly refused: 'rehydrate' | 'tell' | 'silent';
  /** `drop`: dropped, told, rehydrate. `tell`: dropped and told only. `keep`: it stays in the buffer. */
  readonly unsent: 'drop' | 'tell' | 'keep';
  readonly disconnect: 'tell' | 'silent';
  readonly ownDoor: 'rehydrate' | 'ignore';
  readonly checkpointAck: 'none' | 'number';
  /** What a version gap at the replica's door starts: a rehydrate, or only a request for a checkpoint. */
  readonly gap: 'rehydrate' | 'ask';
  /**
   * What the number of another origin counts. `held`: it is the checkpoint's, also when that is lower,
   * and a first write above 1 is a gap. `highest`: it never falls, and a first write is no gap.
   */
  readonly counts: 'held' | 'highest';
  /** What a checkpoint does to a known `applied` of the same owner generation. */
  readonly checkpointFrontier: 'replace' | 'join';
  /** The owner's door takes any version above its number, or only the next one. */
  readonly door: 'above' | 'next';
  /** `applied` while the replica rehydrates. */
  readonly whileRehydrating: 'unknown' | 'known';
  /** Ask for a checkpoint even while one is already awaited. */
  readonly askAgain: boolean;
  /** An own write that comes back relayed and was not posted on this connection. */
  readonly ownRelay: 'rehydrate' | 'ignore';
  /** What the owner answers and relays as held: what this arrival applied, or anything at or below its number. */
  readonly taken: 'applied' | 'number';
  /** The phase in which the held writes are posted after a checkpoint. */
  readonly flushWhile: 'live' | 'joining';
};

export const REPAIRED: Rules = {
  send: 'live',
  resend: 'unposted',
  answer: 'perWrite',
  relay: 'taken',
  refused: 'rehydrate',
  unsent: 'drop',
  disconnect: 'tell',
  ownDoor: 'rehydrate',
  checkpointAck: 'none',
  checkpointFrontier: 'replace',
  door: 'above',
  gap: 'rehydrate',
  counts: 'held',
  whileRehydrating: 'unknown',
  askAgain: false,
  ownRelay: 'rehydrate',
  taken: 'applied',
  flushWhile: 'live',
};

export const BEFORE: Rules = {
  send: 'connected',
  resend: 'all',
  answer: 'echo',
  relay: 'all',
  refused: 'silent',
  unsent: 'keep',
  disconnect: 'silent',
  ownDoor: 'ignore',
  checkpointAck: 'number',
  checkpointFrontier: 'join',
  door: 'above',
  gap: 'ask',
  counts: 'highest',
  whileRehydrating: 'known',
  askAgain: true,
  ownRelay: 'ignore',
  taken: 'number',
  flushWhile: 'live',
};

export type Bounds = {
  /** Writes the writing replica may make. */
  readonly writes: number;
  /** Of those, how many the owner's door refuses, and how many the port cannot carry. */
  readonly refusable: number;
  readonly unsendable: number;
  readonly ownerWrites: number;
  /** Of those, how many a replica's door refuses. */
  readonly ownerRefusable: number;
  /** Times the writer's connection drops with the owner kept. */
  readonly drops: number;
  /** Times the owner is replaced by a fresh one. */
  readonly restarts: number;
  readonly derivations: number;
  /** Times the writer asks for a checkpoint while live, for no reason. */
  readonly extraSubscribes: number;
  /** A second replica that only reads. */
  readonly reader: boolean;
  /** Times the reader's connection drops with the owner kept. */
  readonly readerDrops: number;
  /**
   * What the writer had posted when its connection dropped can still reach an owner that is kept,
   * in the order posted, or be lost from any point on: a closed port still delivers what was
   * posted on it. Without this a drop empties both queues at once.
   */
  readonly late: boolean;
};

/** ordinary, refused by any door that validates it, or not carried by the port */
type Kind = 'ok' | 'bad' | 'raw';
/** `unanswered`: posted, and the connection dropped first. `unposted`: a `write()` still held then. */
type Outcome = '' | 'taken' | 'refused' | 'unsent' | 'unanswered' | 'unposted';
type Phase = 'down' | 'joining' | 'live';

type Up = ['sub'] | ['w', number, Kind];
type Down =
  | ['ckpt', number, string[], number, number]
  | ['env', string, number, Kind]
  | ['ans', number, boolean, number]
  | ['drv', number, string[]];

type Buffered = { v: number; posted: boolean; promise: boolean };

type Replica = {
  phase: Phase;
  /** The owner generation `applied` belongs to, or -1 when unknown. */
  inst: number;
  applied: Record<string, number>;
  /** Its door's number for each other origin; never lowered. */
  seen: Record<string, number>;
  shown: string[];
  buffer: Buffered[];
  derivation: [number, string[]] | null;
  up: Up[];
  down: Down[];
  /** The owner's side of this connection has a subscription. */
  subscribed: boolean;
  /** The first own version posted on this connection, or 0. */
  first: number;
};

type Owner = {
  gen: number;
  held: string[];
  /** Its number for the writer's origin, or -1 when it has none. */
  number: number;
  next: number;
  /** The highest version of the writer that ever arrived here. */
  arrived: number;
};

type Written = { kind: Kind; promise: boolean; outcome: Outcome; gen: number };

export type State = {
  owner: Owner;
  a: Replica;
  b: Replica | null;
  next: number;
  /** The highest own version the writer ever posted. */
  posted: number;
  ledger: Written[];
  /** What dropped connections of the writer had posted and the owner has not yet met, one queue each. */
  stale: [number, Kind][][];
  late: boolean;
  left: {
    writes: number;
    refusable: number;
    unsendable: number;
    ownerWrites: number;
    ownerRefusable: number;
    drops: number;
    restarts: number;
    derivations: number;
    extraSubscribes: number;
    readerDrops: number;
  };
  /** Violations seen on a step, kept so the state that follows shows them. */
  marks: string[];
};

const WRITER = 'a';
const ownerOrigin = (gen: number): string => `o${gen}`;
const dot = (origin: string, v: number): string => `${origin}:${v}`;

const add = (set: string[], d: string): string[] =>
  set.includes(d) ? set : [...set, d].sort();
const same = (x: readonly string[], y: readonly string[]): boolean =>
  x.length === y.length && x.every((d, i) => d === y[i]);

/** Per origin, the highest version in the set. */
export const frontierOf = (set: readonly string[]): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const d of set) {
    const at = d.lastIndexOf(':');
    const origin = d.slice(0, at);
    const v = Number(d.slice(at + 1));
    if ((out[origin] ?? 0) < v) out[origin] = v;
  }
  return out;
};

const sameFrontier = (
  x: Readonly<Record<string, number>>,
  y: Readonly<Record<string, number>>,
): boolean => {
  const keys = Object.keys(x);
  return (
    keys.length === Object.keys(y).length && keys.every((k) => x[k] === y[k])
  );
};

const replica = (phase: Phase): Replica => ({
  phase,
  inst: phase === 'live' ? 0 : -1,
  applied: {},
  seen: {},
  shown: [],
  buffer: [],
  derivation: null,
  up: [],
  down: [],
  subscribed: phase === 'live',
  first: 0,
});

export const initial = (b: Bounds): State => ({
  owner: { gen: 0, held: [], number: -1, next: 1, arrived: 0 },
  a: replica('down'),
  b: b.reader ? replica('live') : null,
  next: 1,
  posted: 0,
  ledger: [],
  stale: [],
  late: b.late,
  left: {
    writes: b.writes,
    refusable: b.refusable,
    unsendable: b.unsendable,
    ownerWrites: b.ownerWrites,
    ownerRefusable: b.ownerRefusable,
    drops: b.drops,
    restarts: b.restarts,
    derivations: b.derivations,
    extraSubscribes: b.extraSubscribes,
    readerDrops: b.readerDrops,
  },
  marks: [],
});

const clone = (s: State): State => JSON.parse(JSON.stringify(s)) as State;
export const keyOf = (s: State): string => JSON.stringify(s);

const replicas = (s: State): Replica[] => (s.b ? [s.a, s.b] : [s.a]);

export type Step = { readonly label: string; readonly to: State };

/** The machine under one rule set: every step a state allows, and the checks on a state. */
export function machine(rules: Rules) {
  const mark = (s: State, what: string): void => {
    if (!s.marks.includes(what)) s.marks = [...s.marks, what].sort();
  };

  const tell = (s: State, v: number, outcome: Outcome, gen = -1): void => {
    const w = s.ledger[v - 1];
    if (w.outcome !== '') mark(s, 'P2 a write with two outcomes');
    w.outcome = outcome;
    w.gen = gen;
  };

  const drop = (r: Replica, v: number): void => {
    r.buffer = r.buffer.filter((e) => e.v !== v);
  };

  const rehydrate = (r: Replica): void => {
    if (r.phase === 'down') return;
    if (r.phase === 'joining' && !rules.askAgain) return;
    if (rules.whileRehydrating === 'unknown') r.inst = -1;
    r.phase = 'joining';
    r.up.push(['sub']);
  };

  /** `stuck`: the send threw and the write stays where it was. */
  const post = (s: State, e: Buffered): 'posted' | 'failed' | 'stuck' => {
    const w = s.ledger[e.v - 1];
    if (w.kind === 'raw') {
      if (rules.unsent === 'keep') return 'stuck';
      drop(s.a, e.v);
      tell(s, e.v, 'unsent');
      return 'failed';
    }
    e.posted = true;
    if (s.a.first === 0) s.a.first = e.v;
    s.a.up.push(['w', e.v, w.kind]);
    if (e.v > s.posted) s.posted = e.v;
    return 'posted';
  };

  const write = (s: State, kind: Kind, promise: boolean): void => {
    const a = s.a;
    const v = s.next++;
    s.ledger.push({ kind, promise, outcome: '', gen: -1 });
    a.shown = add(a.shown, dot(WRITER, v));
    if (a.inst !== -1) a.applied[WRITER] = v;
    const entry: Buffered = { v, posted: false, promise };
    a.buffer.push(entry);
    const open =
      rules.send === 'live' ? a.phase === 'live' : a.phase !== 'down';
    if (!open) return;
    const sent = post(s, entry);
    // the send threw out of the call: no promise was ever handed out for this write
    if (sent === 'stuck') entry.promise = false;
    if (sent === 'failed' && rules.unsent === 'drop') rehydrate(a);
  };

  const onCheckpoint = (
    s: State,
    r: Replica,
    own: boolean,
    gen: number,
    held: string[],
    writerNumber: number,
    ownerNumber: number,
  ): void => {
    const replayed = own ? r.buffer.filter((e) => e.v > writerNumber) : [];
    r.shown = [...held];
    for (const e of replayed) r.shown = add(r.shown, dot(WRITER, e.v));
    if (rules.counts === 'held') r.seen = {};
    if (!own && writerNumber > (r.seen[WRITER] ?? 0))
      r.seen[WRITER] = writerNumber;
    const o = ownerOrigin(gen);
    if (ownerNumber > (r.seen[o] ?? 0)) r.seen[o] = ownerNumber;

    const merged =
      rules.checkpointFrontier === 'join' && r.inst !== -1 && r.inst === gen
        ? { ...r.applied }
        : {};
    for (const [origin, v] of Object.entries(frontierOf(held)))
      if ((merged[origin] ?? 0) < v) merged[origin] = v;
    for (const e of replayed)
      if ((merged[WRITER] ?? 0) < e.v) merged[WRITER] = e.v;
    r.applied = merged;
    r.inst = gen;
    if (!own || rules.flushWhile === 'live') r.phase = 'live';
    if (!own) return;

    if (rules.checkpointAck === 'number')
      for (const e of [...r.buffer])
        if (e.v <= writerNumber) {
          drop(r, e.v);
          tell(s, e.v, 'taken', gen);
        }
    let failed = false;
    for (const e of [...r.buffer]) {
      if (rules.resend === 'unposted' && e.posted) continue;
      const sent = post(s, e);
      if (sent === 'stuck') break;
      if (sent === 'failed') failed = true;
    }
    if (failed && rules.unsent === 'drop') rehydrate(r);
    if (rules.flushWhile === 'joining') r.phase = 'live';
  };

  const onEnvelope = (
    s: State,
    r: Replica,
    own: boolean,
    origin: string,
    v: number,
    kind: Kind,
  ): void => {
    if (r.phase !== 'live') return;
    if (own && origin === WRITER) {
      if (rules.answer === 'echo')
        for (const e of [...r.buffer])
          if (e.v <= v) {
            drop(r, e.v);
            tell(s, e.v, 'taken', s.owner.gen);
          }
      if (rules.ownRelay === 'rehydrate' && (r.first === 0 || v < r.first))
        rehydrate(r);
      return;
    }
    if (kind === 'bad') {
      if (rules.ownDoor === 'rehydrate') rehydrate(r);
      return;
    }
    const known = r.seen[origin] ?? (rules.counts === 'held' ? 0 : undefined);
    if (known !== undefined && v <= known) return;
    if (known !== undefined && v !== known + 1) {
      if (rules.gap === 'rehydrate') rehydrate(r);
      else r.up.push(['sub']);
    }
    r.seen[origin] = v;
    r.shown = add(r.shown, dot(origin, v));
    if (r.phase === 'live' && r.inst !== -1 && (r.applied[origin] ?? 0) < v)
      r.applied[origin] = v;
  };

  const onAnswer = (
    s: State,
    r: Replica,
    v: number,
    refused: boolean,
    gen: number,
  ): void => {
    if (!r.buffer.some((e) => e.v === v)) {
      const told = s.ledger[v - 1].outcome;
      if (
        told !== (refused ? 'refused' : 'taken') ||
        rules.checkpointAck === 'none'
      )
        mark(s, 'P2 an answer for a write that is not waiting for one');
      return;
    }
    if (!refused) {
      drop(r, v);
      tell(s, v, 'taken', gen);
      return;
    }
    if (rules.refused === 'silent') return;
    drop(r, v);
    tell(s, v, 'refused');
    if (rules.refused === 'rehydrate') rehydrate(r);
  };

  const deliverDown = (s: State, r: Replica, own: boolean): void => {
    const m = r.down.shift() as Down;
    if (m[0] === 'ckpt') onCheckpoint(s, r, own, m[1], m[2], m[3], m[4]);
    else if (m[0] === 'env') onEnvelope(s, r, own, m[1], m[2], m[3]);
    else if (m[0] === 'ans') {
      if (own) onAnswer(s, r, m[1], m[2], m[3]);
    } else r.derivation = [m[1], m[2]];
  };

  const fanout = (s: State, m: Down): void => {
    for (const r of replicas(s)) if (r.subscribed) r.down.push(m);
  };

  /** The owner's door for a routed write; true when the owner says it holds the write. */
  const door = (s: State, v: number, kind: Kind): boolean => {
    const o = s.owner;
    if (kind === 'bad') return false;
    if (o.number !== -1 && v <= o.number) return rules.taken === 'number';
    if (rules.door === 'next' && v !== (o.number === -1 ? 0 : o.number) + 1)
      return false;
    o.number = v;
    o.held = add(o.held, dot(WRITER, v));
    return true;
  };

  const deliverUp = (s: State, r: Replica): void => {
    const o = s.owner;
    const m = r.up.shift() as Up;
    if (m[0] === 'sub') {
      r.subscribed = true;
      r.down.push([
        'ckpt',
        o.gen,
        [...o.held],
        o.number === -1 ? 0 : o.number,
        o.next - 1,
      ]);
      return;
    }
    const [, v, kind] = m;
    if (v <= o.arrived) mark(s, 'P3 a version arrived out of order');
    else o.arrived = v;
    const holds = door(s, v, kind);
    if (rules.answer === 'perWrite') r.down.push(['ans', v, !holds, o.gen]);
    if (rules.answer === 'echo' || rules.relay === 'all' || holds)
      fanout(s, ['env', WRITER, v, kind]);
  };

  /** A write a dropped connection had posted reaches the owner. Its answer has nobody to go to. */
  const deliverLate = (s: State, q: number): void => {
    const [v, kind] = s.stale[q].shift() as [number, Kind];
    if (!s.stale[q].length) s.stale.splice(q, 1);
    if (v > s.owner.arrived) s.owner.arrived = v;
    const holds = door(s, v, kind);
    if (rules.answer === 'echo' || rules.relay === 'all' || holds)
      fanout(s, ['env', WRITER, v, kind]);
  };

  const disconnect = (
    s: State,
    r: Replica,
    own: boolean,
    ownerKept = false,
  ): void => {
    if (own && ownerKept && s.late) {
      const posted = r.up.flatMap((m): [number, Kind][] =>
        m[0] === 'w' ? [[m[1], m[2]]] : [],
      );
      if (posted.length) s.stale.push(posted);
    }
    r.phase = 'down';
    r.inst = -1;
    r.up = [];
    r.down = [];
    r.subscribed = false;
    r.first = 0;
    if (!own) return;
    for (const e of [...r.buffer]) {
      if (e.promise) {
        drop(r, e.v);
        tell(s, e.v, e.posted ? 'unanswered' : 'unposted');
      } else if (rules.disconnect === 'silent') {
        drop(r, e.v);
      } else if (e.posted) {
        drop(r, e.v);
        tell(s, e.v, 'unanswered');
      }
    }
  };

  const connect = (r: Replica): void => {
    r.phase = 'joining';
    r.up.push(['sub']);
  };

  /** Steps that only move what is already in flight, or bring a replica back. */
  const settling = (s: State): Step[] => {
    const out: Step[] = [];
    const step = (label: string, f: (n: State) => void): void => {
      const n = clone(s);
      f(n);
      out.push({ label, to: n });
    };
    const names: ['a', 'b'] = ['a', 'b'];
    for (const name of names) {
      const r = s[name];
      if (!r) continue;
      const own = name === 'a';
      const get = (n: State): Replica => n[name] as Replica;
      if (r.phase === 'down') step(`${name} connects`, (n) => connect(get(n)));
      if (r.up.length)
        step(`owner takes ${r.up[0].join(' ')} from ${name}`, (n) =>
          deliverUp(n, get(n)),
        );
      if (r.down.length)
        step(`${name} takes ${show(r.down[0])}`, (n) =>
          deliverDown(n, get(n), own),
        );
    }
    s.stale.forEach((queue, q) => {
      step(`owner takes late w ${queue[0].join(' ')} from a`, (n) =>
        deliverLate(n, q),
      );
      step(
        `what a dropped connection posted from ${queue[0][0]} on is lost`,
        (n) => {
          n.stale.splice(q, 1);
        },
      );
    });
    return out;
  };

  const acting = (s: State): Step[] => {
    const out: Step[] = [];
    const step = (label: string, f: (n: State) => void): void => {
      const n = clone(s);
      f(n);
      out.push({ label, to: n });
    };
    const { left, a, owner } = s;
    if (left.writes > 0) {
      const kinds: Kind[] = ['ok'];
      if (left.refusable > 0) kinds.push('bad');
      if (left.unsendable > 0) kinds.push('raw');
      for (const kind of kinds)
        for (const promise of [false, true]) {
          // a promise is handed out only while connected
          if (promise && a.phase === 'down') continue;
          step(
            `a writes ${s.next} (${kind}, ${promise ? 'write()' : 'store'})`,
            (n) => {
              n.left.writes--;
              if (kind === 'bad') n.left.refusable--;
              if (kind === 'raw') n.left.unsendable--;
              write(n, kind, promise);
            },
          );
        }
    }
    if (left.ownerWrites > 0) {
      const kinds: Kind[] = ['ok'];
      if (left.ownerRefusable > 0) kinds.push('bad');
      for (const kind of kinds)
        step(`owner writes ${owner.next} (${kind})`, (n) => {
          n.left.ownerWrites--;
          if (kind === 'bad') n.left.ownerRefusable--;
          const o = n.owner;
          const v = o.next++;
          o.held = add(o.held, dot(ownerOrigin(o.gen), v));
          fanout(n, ['env', ownerOrigin(o.gen), v, kind]);
        });
    }
    if (left.drops > 0 && a.phase !== 'down')
      step('the connection of a drops', (n) => {
        n.left.drops--;
        disconnect(n, n.a, true, true);
      });
    if (left.readerDrops > 0 && s.b && s.b.phase !== 'down')
      step('the connection of b drops', (n) => {
        n.left.readerDrops--;
        disconnect(n, n.b as Replica, false, true);
      });
    if (left.restarts > 0)
      step('the owner is replaced', (n) => {
        n.left.restarts--;
        n.owner = {
          gen: n.owner.gen + 1,
          held: [],
          number: -1,
          next: 1,
          arrived: 0,
        };
        n.stale = [];
        disconnect(n, n.a, true);
        if (n.b) disconnect(n, n.b, false);
      });
    if (left.derivations > 0)
      step('owner publishes a derivation', (n) => {
        n.left.derivations--;
        for (const r of replicas(n))
          if (r.phase !== 'down')
            r.down.push(['drv', n.owner.gen, [...n.owner.held]]);
      });
    if (left.extraSubscribes > 0 && a.phase === 'live')
      step('a asks for a checkpoint', (n) => {
        n.left.extraSubscribes--;
        n.a.up.push(['sub']);
      });
    return out;
  };

  /** What is wrong with this state, by property. */
  const violations = (s: State): string[] => {
    const out = [...s.marks];
    const { owner, a, ledger } = s;
    ledger.forEach((w, i) => {
      const v = i + 1;
      const buffered = a.buffer.some((e) => e.v === v);
      const held = owner.held.includes(dot(WRITER, v));
      if (w.outcome === 'taken' && w.gen === owner.gen && !held)
        out.push('P1 settled as taken, and the owner does not hold it');
      if (!buffered && w.outcome === '')
        out.push('P2 a write left the buffer and nobody was told');
      // the next two cannot fail under any rule set here: an outcome is only told as its write
      // leaves the buffer, and the kind of a write decides what a door does with it. They guard
      // the model against its own mistakes.
      if (buffered && w.outcome !== '')
        out.push('P2 a write has an outcome and is still buffered');
      if (
        (w.outcome === 'refused' ||
          w.outcome === 'unsent' ||
          w.outcome === 'unposted') &&
        held
      )
        out.push('P2 told refused, unsent or unposted, and the owner holds it');
      if (
        w.kind === 'ok' &&
        (w.outcome === 'refused' || w.outcome === 'unsent')
      )
        out.push('P7 a good write was told refused or unsent');
    });
    for (const e of a.buffer)
      if (!e.posted && e.v <= s.posted)
        out.push('P3 a held write is below a posted one');
    for (const r of replicas(s)) {
      if (r.inst !== -1 && !sameFrontier(r.applied, frontierOf(r.shown)))
        out.push('P5 applied is not the frontier of what is shown');
      const d = r.derivation;
      if (
        d &&
        r.inst === d[0] &&
        sameFrontier(r.applied, frontierOf(d[1])) &&
        !same(r.shown, d[1])
      )
        out.push('P4 a derivation reads as current over another document');
    }
    return [...new Set(out)];
  };

  /** The frontier predicate against the owner as it is this instant, not as a message carried it. */
  const outsideView = (s: State): boolean =>
    replicas(s).every(
      (r) =>
        r.inst !== s.owner.gen ||
        !sameFrontier(r.applied, frontierOf(s.owner.held)) ||
        same(r.shown, s.owner.held),
    );

  const quiet = (s: State): boolean =>
    !s.stale.length &&
    replicas(s).every(
      (r) => r.phase !== 'down' && !r.up.length && !r.down.length,
    );

  /** A quiet state is settled when every replica is live on the owner's document and nothing waits. */
  const settled = (s: State): boolean =>
    s.a.buffer.length === 0 &&
    s.ledger.every((w) => w.outcome !== '') &&
    replicas(s).every(
      (r) =>
        r.phase === 'live' &&
        r.inst === s.owner.gen &&
        same(r.shown, s.owner.held) &&
        sameFrontier(r.applied, frontierOf(s.owner.held)),
    );

  return { settling, acting, violations, outsideView, quiet, settled };
}

const show = (m: Down): string => {
  if (m[0] === 'ckpt') return `checkpoint of generation ${m[1]} {${m[2]}}`;
  if (m[0] === 'env') return `envelope ${m[1]}:${m[2]}`;
  if (m[0] === 'ans') return `answer ${m[2] ? 'refused' : 'taken'} ${m[1]}`;
  return `derivation {${m[2]}}`;
};

export type Report = {
  readonly states: number;
  /** Per violated property, the shortest run that reaches it. */
  readonly witnesses: Readonly<Record<string, readonly string[]>>;
  /** A state from which what is in flight does not end settled, with the run to it. */
  readonly unsettled: readonly string[] | null;
  /** The shortest run to a state where the outside view of the frontier predicate is false. */
  readonly outside: readonly string[] | null;
  readonly counts: Readonly<Record<string, number>>;
};

/**
 * Visits every state the bounds allow, breadth first, so each witness is a shortest one. A state
 * that violates a property is not expanded, unless `past` is set: then the search goes on through
 * it, and a property that only fails behind another one still gets its witness. For every state
 * that violates nothing, every way of delivering what is in flight (and of reconnecting) must
 * end, and end settled.
 */
export function explore(
  rules: Rules,
  bounds: Bounds,
  opt?: { readonly past?: boolean; readonly cap?: number },
): Report {
  const m = machine(rules);
  const start = keyOf(initial(bounds));
  // a state is kept as its key alone and parsed again when it is expanded
  const ids = new Map<string, number>([[start, 0]]);
  const keys: string[] = [start];
  const parent: number[] = [-1];
  const label: string[] = [''];
  const labels = new Map<string, string>();
  const sound: boolean[] = [];
  const witnesses: Record<string, string[]> = {};
  const counts: Record<string, number> = {
    checkpoints: 0,
    answersTaken: 0,
    answersRefused: 0,
    heldFlushed: 0,
    duplicateArrivals: 0,
    lateArrivals: 0,
    lateBelowTheNumber: 0,
    settledStates: 0,
  };
  let outside: string[] | null = null;
  const at = (id: number): State => JSON.parse(keys[id]) as State;

  const runTo = (id: number): string[] => {
    const run: string[] = [];
    for (let i = id; parent[i] !== -1; i = parent[i]) run.push(label[i]);
    return run.reverse();
  };

  for (let head = 0; head < keys.length; head++) {
    const s = at(head);
    const found = m.violations(s);
    sound[head] = found.length === 0;
    for (const what of found) witnesses[what] ??= runTo(head);
    if (!outside && !m.outsideView(s)) outside = runTo(head);
    if (found.length && !opt?.past) continue;
    if (!found.length && m.quiet(s) && m.settled(s)) counts['settledStates']++;
    for (const step of [...m.settling(s), ...m.acting(s)]) {
      tally(counts, s, step);
      const key = keyOf(step.to);
      if (ids.has(key)) continue;
      if (opt?.cap !== undefined && keys.length >= opt.cap)
        throw new Error(`more than ${opt.cap} states`);
      ids.set(key, keys.length);
      keys.push(key);
      parent.push(head);
      let l = labels.get(step.label);
      if (l === undefined) labels.set(step.label, (l = step.label));
      label.push(l);
    }
  }

  // every way of settling ends, and ends settled: depth first over the settling steps alone
  const ON_STACK = 0;
  const ENDS_SETTLED = 1;
  const DOES_NOT = 2;
  const verdict = new Map<number, number>();
  let unsettled: string[] | null = null;
  const endsSettled = (id: number): boolean => {
    const known = verdict.get(id);
    if (known !== undefined) return known === ENDS_SETTLED;
    if (!sound[id] && !opt?.past) {
      verdict.set(id, ENDS_SETTLED); // not expanded: it is reported by its own property
      return true;
    }
    verdict.set(id, ON_STACK);
    const s = at(id);
    const steps = m.settling(s);
    let ok = steps.length > 0 || m.settled(s);
    if (!ok)
      unsettled ??= [
        ...runTo(id),
        '(nothing is in flight, and it is not settled)',
      ];
    for (const step of steps) {
      if (endsSettled(ids.get(keyOf(step.to)) as number)) continue;
      ok = false;
      break;
    }
    verdict.set(id, ok ? ENDS_SETTLED : DOES_NOT);
    return ok;
  };
  for (let id = 0; id < keys.length; id++) {
    if (endsSettled(id)) continue;
    unsettled ??= [...runTo(id), '(settling from here goes round for ever)'];
    break;
  }

  return { states: keys.length, witnesses, unsettled, outside, counts };
}

const tally = (
  counts: Record<string, number>,
  from: State,
  step: Step,
): void => {
  const l = step.label;
  if (l.includes('takes checkpoint')) counts['checkpoints']++;
  if (l.includes('answer taken')) counts['answersTaken']++;
  if (l.includes('answer refused')) counts['answersRefused']++;
  if (l.startsWith('owner takes w')) {
    const v = Number(l.split(' ')[3]);
    if (from.owner.number !== -1 && v <= from.owner.number)
      counts['duplicateArrivals']++;
  }
  if (l.startsWith('owner takes late w')) {
    counts['lateArrivals']++;
    const v = Number(l.split(' ')[4]);
    if (from.owner.number !== -1 && v <= from.owner.number)
      counts['lateBelowTheNumber']++;
  }
  if (l.startsWith('a takes checkpoint')) {
    const before = from.a.buffer.filter((e) => !e.posted).length;
    const after = step.to.a.buffer.filter((e) => !e.posted).length;
    if (before > after) counts['heldFlushed']++;
  }
};

export type Scripted = {
  /** Every violation met on the way, in the order met. */
  readonly violations: readonly string[];
  readonly settled: boolean;
  readonly end: State;
};

/**
 * Follows a script from the initial state. An entry is the start of a step's label, or `settle`:
 * deliver what is in flight and reconnect, first step first, until nothing is left to do.
 */
export function follow(
  rules: Rules,
  bounds: Bounds,
  script: readonly string[],
): Scripted {
  const m = machine(rules);
  let s = initial(bounds);
  const met: string[] = [];
  const note = (): void => {
    for (const what of m.violations(s)) if (!met.includes(what)) met.push(what);
  };
  for (const entry of script) {
    if (entry === 'settle') {
      for (let guard = 0; guard < 1000; guard++) {
        const steps = m.settling(s);
        if (!steps.length) break;
        s = steps[0].to;
        note();
      }
      continue;
    }
    const step = [...m.settling(s), ...m.acting(s)].find((x) =>
      x.label.startsWith(entry),
    );
    if (!step) throw new Error(`no step "${entry}" from here`);
    s = step.to;
    note();
  }
  return { violations: met, settled: m.quiet(s) && m.settled(s), end: s };
}
