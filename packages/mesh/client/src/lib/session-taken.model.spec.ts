import { describe, expect, it, vi } from 'vitest';

/**
 * A pure model of what happens between the engine taking a write and the session recording it. It
 * imports nothing of the library.
 *
 * A write goes through three steps, and application code can raise between any two of them:
 * TAKEN (it has a number), TOLD (the session hears of it), RECORDED (it is in the journal, and so
 * sent). A call can also raise before its write has a number, which leaves the edit pending.
 *
 * Rules
 * - A told write is recorded, also when the check of the policy raised about it.
 * - The numbers a call took are its group, recorded as one: at the end of the call when all were
 *   told, else once the last one is. A call that raised flushes once more before it ends. A write
 *   joins the group its number falls in, never the group that happens to be open.
 * - A re-author's group holds the answer to its conflict. A seed's group holds its adoption.
 * - A refused write (the policy said no) ends the session and counts as never saved.
 * - What comes in and raises before it was taken, and an install that raises, give the connection
 *   up; the next one asks for a snapshot. An install flushes first, and none happens over an open
 *   group.
 * - `acked` counts what was taken and not told, and every open group.
 *
 * Laws, checked after every action
 * - RECORDED: records hold every number once and in order; a number is recorded, in an open group,
 *   untold, or the session has ended and does not say acked.
 * - TOGETHER: a call's numbers are in one record group, with the answer or the adoption it owes.
 * - HONEST: `acked` only when the relay holds or has judged every number taken.
 * - ORDER: the relay never sees a number out of order, nor one above a hole.
 * - TIMER: a session that is neither live nor ended has a reconnect scheduled.
 * - SOON: a call that raised once leaves nothing untold.
 * - AGREE: once nothing raises any more, document and room are equal and `acked` is true.
 *
 * NON-COVERAGE: values, cites and folds (a write is its number); a pending edit joins the next
 * write as the engine lets it, which the model shows as a plain write of its own; the order in
 * which groups reach storage and storage that fails (session-journal.model.spec.ts); the
 * generations, receipts and the seed's carried writes (session.model and generation-cut.model);
 * the shells (shell.model.spec.ts); a call made by a subscriber while it is being told of another
 * write, beyond a telling that is cut short.
 */

vi.setConfig({ testTimeout: 120_000 });

type Rules = {
  /** What a raised call wrote is dropped. */
  readonly dropRaised?: boolean;
  /** A raise of the policy's check loses the write it was asked about. */
  readonly policyDrops?: boolean;
  /** A call that raised is not flushed again. */
  readonly noSecondFlush?: boolean;
  /** What is untold as the call ends is recorded on its own later. */
  readonly lateAlone?: boolean;
  /** A told write joins the running call, whatever its number. */
  readonly runningTakesAll?: boolean;
  /** `acked` counts records only. */
  readonly countRecordsOnly?: boolean;
  /** A write the policy refused is not counted. */
  readonly refusedUncounted?: boolean;
  /** A raise as something comes in is let go. */
  readonly incomingLetGo?: boolean;
  /** An install that raises leaves the connection as it is. */
  readonly installLetGo?: boolean;
  /** An install does not flush first. */
  readonly installOverUntold?: boolean;
  /** A seed told late is recorded as a plain write. */
  readonly seedPlain?: boolean;
};

const ACTS = [
  'write',
  'refused',
  'group',
  'reauthor',
  'flush',
  'peer',
  'drop',
  'connect',
  'crash',
] as const;
type Act = (typeof ACTS)[number] | 'no';
// bit 0: before the number; bit 1: taken and not told; bit 2: the policy, as it is told; bit 3:
// another subscriber, after it was told; bit 4: the same places raise again in the second flush;
// bit 5: the act runs inside the telling of a write that met a raise, so nobody is told meanwhile
type Step = readonly [Act, number];

type Kind = 'plain' | 'group' | 'reauthor' | 'seed';
type Call = {
  readonly from: number;
  to: number;
  readonly kind: Kind;
  readonly answers: number | null;
  readonly caught: number[];
};
type Rec = {
  readonly writes: readonly number[];
  readonly answers: number | null;
  readonly adopts: boolean;
};

class Raise extends Error {}

function run(script: readonly Step[], rules: Rules): string | null {
  // the engine
  let own = 0;
  let pending = 0;
  let untold: number[] = [];
  let shown = new Set<string>();
  // what the harness knows of each number, whatever the session makes of it
  const truth = new Map<number, { call: Call; bad: boolean }>();
  // the session
  let journal: Rec[] = [];
  let open: Call[] = [];
  let heard = 0;
  let unsaved = 0;
  let ended = false;
  let endedAcked = false;
  let live = false;
  let timer = true;
  let conflicts: number[] = [];
  let acks = new Set<number>();
  let sentHere = new Set<number>();
  let sayNo = false;
  // the relay
  const room = new Set<string>();
  const judged = new Set<number>();
  let relayMax = 0;
  let peers = 0;
  let broken: string | null = null;
  const fail = (law: string): void => void (broken ??= law);

  let faults = 0;
  let muted = false;
  let installing = false;
  const ask = (bit: number): void => {
    if (!(faults & (1 << bit))) return;
    faults &= ~(1 << bit);
    throw new Raise();
  };

  const recorded = (): number[] => journal.flatMap((r) => r.writes);
  const outstanding = (): boolean =>
    unsaved > 0 ||
    recorded().some(
      (v) => !acks.has(v) && !conflicts.includes(v) && !answered(v),
    ) ||
    conflicts.length > 0 ||
    (!rules.countRecordsOnly && (own > heard || open.length > 0));
  const acked = (): boolean => (ended ? endedAcked : !outstanding());

  const giveUp = (): void => {
    live = false;
    timer = true;
  };
  const end = (): void => {
    endedAcked = !outstanding();
    ended = true;
    live = false;
    timer = false;
  };

  const send = (v: number): void => {
    if (sentHere.has(v)) return;
    sentHere.add(v);
    if (judged.has(v)) return answer(v);
    if (room.has(`a${v}`)) {
      acks.add(v);
      return;
    }
    if (v <= relayMax) return fail('ORDER: sent below what the relay holds');
    if (v !== relayMax + 1) fail('ORDER: sent above a hole');
    relayMax = v;
    if (truth.get(v)?.bad) {
      judged.add(v);
      return answer(v);
    }
    room.add(`a${v}`);
    acks.add(v);
  };
  // refused: a conflict, and its effect leaves the document with the next snapshot
  const answer = (v: number): void => {
    if (!journal.some((r) => r.answers === v) && !conflicts.includes(v))
      conflicts.push(v);
    if (shown.has(`a${v}`)) giveUp();
  };
  const pump = (): void => {
    for (const v of recorded()) {
      if (!live) return;
      if (!acks.has(v) && !conflicts.includes(v) && !answered(v)) send(v);
    }
  };
  const answered = (v: number): boolean => journal.some((r) => r.answers === v);

  const record = (r: Rec): void => {
    if (!r.writes.length) return;
    if (ended) {
      unsaved += r.writes.length;
      return;
    }
    journal.push(r);
    if (r.answers !== null)
      conflicts = conflicts.filter((v) => v !== r.answers);
    if (r.adopts && installing) {
      live = true;
      timer = false;
    }
    pump();
  };
  const recordCall = (c: Call): void =>
    record({
      writes: c.caught,
      answers: c.kind === 'reauthor' ? c.answers : null,
      adopts: c.kind === 'seed',
    });

  const hear = (v: number): void => {
    heard = v;
    if (ended) {
      unsaved++;
      return;
    }
    if (sayNo) {
      if (!rules.refusedUncounted) unsaved++;
      return end();
    }
    let raised = false;
    try {
      ask(2);
    } catch {
      raised = true;
      if (rules.policyDrops) throw new Raise();
    }
    const running = open.at(-1);
    const c =
      rules.runningTakesAll && running?.to === Infinity
        ? running
        : open.find((x) => v > x.from && v <= x.to);
    if (!c) record({ writes: [v], answers: null, adopts: false });
    else {
      c.caught.push(v);
      if (c.to === v) {
        open = open.filter((x) => x !== c);
        recordCall(c);
      }
    }
    if (raised) throw new Raise();
  };

  const tell = (): void => {
    while (untold.length && !muted) {
      const v = untold.shift() as number;
      let raised = false;
      try {
        hear(v);
      } catch {
        raised = true;
      }
      ask(3);
      if (raised) throw new Raise();
    }
  };
  const take = (call: Call, bad = false): void => {
    own++;
    truth.set(own, { call, bad });
    shown.add(`a${own}`);
    untold.push(own);
    ask(1);
    tell();
  };
  const plain = (): Call => ({
    from: own,
    to: own + 1,
    kind: 'plain',
    answers: null,
    caught: [],
  });
  const flush = (): void => {
    tell();
    while (pending) {
      ask(0);
      pending--;
      const running = open.at(-1);
      take(running?.to === Infinity ? running : plain());
    }
  };
  const write = (call: Call, bad = false): void => {
    try {
      ask(0);
    } catch (e) {
      // the edit has no number: it goes out with the next flush
      if (call.kind !== 'seed') pending++;
      throw e;
    }
    take(call, bad);
  };

  const inCall = (
    kind: Kind,
    answers: number | null,
    body: (c: Call) => void,
  ) => {
    const call: Call = { from: own, to: Infinity, kind, answers, caught: [] };
    open.push(call);
    const again = faults & 16 ? faults & 15 : 0;
    let raised = false;
    try {
      body(call);
      flush();
    } catch {
      raised = true;
      faults = again;
      try {
        if (!rules.noSecondFlush) flush();
      } catch {
        // the first raise stands
      }
    }
    faults = 0;
    call.to = own;
    // by its own numbers: an older write may still be untold while this call took nothing
    const isTold = ended || (call.caught.at(-1) ?? call.from) >= own;
    if (raised && !again && !muted && !isTold)
      fail('SOON: a call that raised once leaves a write for later');
    if (isTold || rules.dropRaised || rules.lateAlone)
      open = open.filter((x) => x !== call);
    if (raised && rules.dropRaised) unsaved += call.caught.length;
    else if (isTold || rules.lateAlone) recordCall(call);
    else if (rules.seedPlain && kind === 'seed')
      open = open.filter((x) => x !== call);
    if (raised) throw new Raise();
  };

  const connect = (): void => {
    if (ended || live) return;
    timer = false;
    sentHere = new Set();
    try {
      if (!rules.installOverUntold) flush();
      if (!rules.installOverUntold && own > heard) throw new Raise();
      if (own === 0 && !room.size) {
        installing = true;
        inCall('seed', null, (c) => write(c));
        if (!live) throw new Raise();
        return;
      }
      ask(1);
      shown = new Set(room);
      for (const v of [...recorded(), ...open.flatMap((c) => c.caught)])
        if (!judged.has(v)) shown.add(`a${v}`);
      live = true;
      pump();
    } catch {
      if (!rules.installLetGo && !live) giveUp();
    } finally {
      installing = false;
    }
  };

  const check = (): void => {
    const all = recorded();
    if (all.some((v, i) => i > 0 && v <= all[i - 1]))
      fail('RECORDED: a number twice or out of order');
    const somewhere = new Set([
      ...all,
      ...untold,
      ...open.flatMap((c) => c.caught),
    ]);
    for (let v = 1; v <= own; v++)
      if (!somewhere.has(v) && !(ended && !acked()))
        fail('RECORDED: a number is nowhere');
    const of = new Map<Call, Set<Rec>>();
    for (const r of journal)
      for (const v of r.writes) {
        const call = truth.get(v)?.call;
        if (!call) continue;
        if (call.kind === 'reauthor' && r.answers !== call.answers)
          fail('TOGETHER: a replacement without its answer');
        if (call.kind === 'seed' && !r.adopts)
          fail('TOGETHER: a seed without its adoption');
        of.set(call, (of.get(call) ?? new Set()).add(r));
      }
    for (const [call, recs] of of)
      if (call.kind !== 'plain' && recs.size > 1)
        fail('TOGETHER: a call in two groups');
    for (const r of journal)
      if (
        r.answers !== null &&
        r.writes.length > 0 &&
        !r.writes.some((v) => truth.get(v)?.call.answers === r.answers)
      )
        fail('TOGETHER: an answer without its replacement');
    if (acked())
      for (let v = 1; v <= own; v++)
        if (!room.has(`a${v}`) && !judged.has(v))
          fail('HONEST: acked and not in the room');
    if (!live && !ended && !timer) fail('TIMER: nothing brings it back');
  };

  const act = ([a, mask]: Step): void => {
    faults = mask & 31;
    muted = !!(mask & 32);
    try {
      if (a === 'write') write(plain());
      else if (a === 'refused') write(plain(), true);
      else if (a === 'group')
        inCall('group', null, (c) => {
          write(c);
          write(c);
        });
      else if (a === 'reauthor') {
        const c = conflicts[0];
        flush();
        if (c !== undefined && conflicts.includes(c) && !ended)
          inCall('reauthor', c, (x) => write(x));
      } else if (a === 'flush') flush();
      else if (a === 'no') {
        sayNo = true;
        write(plain());
      } else if (a === 'drop') {
        if (live) giveUp();
      } else if (a === 'connect') connect();
      else if (a === 'peer') {
        room.add(`p${++peers}`);
        if (live) {
          try {
            ask(0);
            shown.add(`p${peers}`);
          } catch {
            if (!rules.incomingLetGo) giveUp();
          }
        }
      } else if (a === 'crash' && !ended) {
        // the memory is gone: what was recorded is all there is
        untold = [];
        open = [];
        pending = 0;
        unsaved = 0;
        for (let v = (recorded().at(-1) ?? 0) + 1; v <= own; v++)
          truth.delete(v);
        own = heard = recorded().at(-1) ?? 0;
        shown = new Set([...room].filter((x) => x[0] === 'p'));
        for (const v of recorded())
          if (!conflicts.includes(v)) shown.add(`a${v}`);
        giveUp();
      }
    } catch (e) {
      if (!(e instanceof Raise)) throw e;
    }
    faults = 0;
    muted = false;
    sayNo = false;
    check();
  };
  for (const s of script) {
    act(s);
    if (broken) return broken;
  }
  if (ended) return broken;
  // each connection ends at its first refused write
  for (let i = 0; i < 4 || (!live && i < 64); i++) {
    act(['flush', 0]);
    act(['connect', 0]);
    for (const c of [...conflicts]) {
      // discarded: it was judged and its effect is gone
      journal.push({ writes: [], answers: c, adopts: false });
      conflicts = conflicts.filter((v) => v !== c);
    }
  }
  if (broken) return broken;
  const want = [...room].sort().join();
  if (!live || [...shown].sort().join() !== want) return 'AGREE: apart at rest';
  return acked() ? null : 'AGREE: never acked';
}

const steps = (masks: readonly number[]): Step[] =>
  [...ACTS, 'no' as const].flatMap((a) =>
    masks.map((m): Step => [a, a === 'crash' || a === 'drop' ? 0 : m]),
  );
const unique = (all: Step[]): Step[] => [
  ...new Map(all.map((s) => [s.join(), s])).values(),
];
const START: Step[] = [['connect', 0]];

/** Every script of `depth` acts from `from`, each act with every one of `masks`. */
function search(
  rules: Rules,
  depth: number,
  masks: readonly number[],
  from: readonly Step[] = START,
): { runs: number; found: Map<string, Step[]> } {
  const alphabet = unique(steps(masks));
  const found = new Map<string, Step[]>();
  let runs = 0;
  const walk = (script: Step[], left: number): void => {
    runs++;
    const law = run(script, rules);
    if (law !== null) {
      if (!found.has(law)) found.set(law, script);
      return;
    }
    if (left) for (const s of alphabet) walk([...script, s], left - 1);
  };
  walk([...from], depth);
  return { runs, found };
}

const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

function wander(rules: Rules, runs: number, length: number) {
  const found = new Map<string, Step[]>();
  const alphabet = [...ACTS, 'no' as const];
  for (let seed = 1; seed <= runs; seed++) {
    const r = random(seed);
    const script: Step[] = [];
    for (let i = 0; i < length; i++) {
      // the act that ends the session comes only near the end
      const a = alphabet[Math.floor(r() * (i < length - 2 ? 9 : 10))];
      script.push([a, r() < 0.5 ? 0 : Math.floor(r() * 64)]);
    }
    const law = run(script, rules);
    if (law !== null && !found.has(law)) found.set(law, script);
  }
  return found;
}

const laws = (found: Map<string, Step[]>): string[] =>
  [...found].map(([law, script]) => `${law} <- ${script.join(' ')}`);
const MASKS = [0, 1, 2, 4, 8, 32, 17, 26];

describe('taken, told, recorded', () => {
  it('every script of three acts keeps the laws', () => {
    const { runs, found } = search({}, 3, MASKS);
    expect(laws(found)).toEqual([]);
    expect(runs).toBeGreaterThan(200_000);
  });

  it('from a refused write, every script of two acts under every raise keeps them', () => {
    const every = Array.from({ length: 64 }, (_, m) => m);
    const { found } = search({}, 2, every, [...START, ['refused', 0]]);
    expect(laws(found)).toEqual([]);
  });

  it('long random scripts keep them', () => {
    expect(laws(wander({}, 60_000, 16))).toEqual([]);
  });

  // each rule has its other side: the law it is there for turns red
  const others: readonly [keyof Rules, RegExp][] = [
    ['dropRaised', /^RECORDED|^ORDER/],
    ['policyDrops', /^RECORDED: a number is nowhere/],
    ['noSecondFlush', /^SOON/],
    ['lateAlone', /^TOGETHER/],
    ['runningTakesAll', /^TOGETHER/],
    ['countRecordsOnly', /^HONEST/],
    ['refusedUncounted', /^RECORDED|^HONEST/],
    ['incomingLetGo', /^AGREE/],
    ['installLetGo', /^TIMER/],
    ['installOverUntold', /./],
    ['seedPlain', /^TOGETHER: a seed/],
  ];
  it.each(others)('without its rule (%s) a law is red', (rule, law) => {
    const { found } = search({ [rule]: true }, 2, MASKS, [
      ...START,
      ['refused', 0],
    ]);
    const fresh = search({ [rule]: true }, 2, MASKS, []);
    const all = [
      ...laws(found),
      ...laws(fresh.found),
      ...laws(wander({ [rule]: true }, 3_000, 16)),
    ];
    expect(all.filter((x) => law.test(x))).not.toEqual([]);
  });
});
