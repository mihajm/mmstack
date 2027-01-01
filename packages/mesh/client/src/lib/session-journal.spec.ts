import { OP_PROTO_VERSION, type OpEnvelope } from '@mmstack/primitives/core';
import { describe, expect, it } from 'vitest';
import {
  emissionFloorOf,
  floorAt,
  foldJournal,
  heldConflicts,
  INITIAL_JOURNAL_STATE,
  isJournalRecord,
  isJournalState,
  isPendingWrite,
  lostSeed,
  parkedBySeed,
  pendingEnvelopes,
  pendingSeed,
  restoreInput,
  sendQueue,
  unstoredWrites,
  type JournalGeneration,
  type JournalRecord,
  type JournalState,
  type JournalVerdict,
  type PathEpoch,
} from './session-journal';

const O = 'c';

type Op = {
  readonly path: readonly (string | number)[];
  readonly epoch: number;
  readonly kind?: 'set' | 'delete' | 'clear';
};

function envOf(
  version: number,
  ops: readonly Op[],
  o: { seed?: boolean; instance?: string } = {},
): OpEnvelope {
  return {
    proto: OP_PROTO_VERSION,
    instance: o.instance ?? '',
    origin: O,
    writer: 'w',
    version,
    hlc: { p: 1000 + version, l: 0 },
    policyVersion: 0,
    ops: ops.map((op) =>
      (op.kind ?? 'set') === 'set'
        ? {
            kind: 'set' as const,
            path: op.path,
            next: version,
            cites: [],
            epoch: op.epoch,
          }
        : op.kind === 'delete'
          ? {
              kind: 'delete' as const,
              path: op.path,
              prev: null,
              cites: [],
              epoch: op.epoch,
            }
          : {
              kind: 'clear' as const,
              path: op.path,
              cites: [],
              epoch: op.epoch,
            },
    ),
    ...(o.seed ? { seed: true as const } : {}),
  };
}

const write = (
  version: number,
  path: string | readonly (string | number)[] = 'a',
  epoch = 0,
  bump = false,
): JournalRecord => {
  const p = typeof path === 'string' ? [path] : path;
  return {
    k: 'write',
    env: envOf(version, [{ path: p, epoch }]),
    intent: { raws: [{ kind: 'set', path: p, next: version }], bump },
  };
};
const seed = (
  version: number,
  carried: readonly number[] = [],
  conflicts: readonly number[] = [],
  schema?: number,
): JournalRecord => ({
  k: 'seed',
  env: envOf(version, [{ path: [], epoch: 0 }], { seed: true }),
  carried,
  conflicts,
  ...(schema === undefined ? {} : { schema }),
});
const gen = (
  instance: string,
  index = 0,
  lineage = 'L',
): JournalGeneration => ({
  lineage,
  instance,
  index,
  replayBase: 0,
});
const adopted = (
  instance: string,
  evidence?: readonly PathEpoch[],
  index = 0,
): JournalRecord => ({
  k: 'adopted',
  gen: gen(instance, index),
  ...(evidence ? { evidence } : {}),
});
const acked = (version: number, receipt = false): JournalRecord => ({
  k: 'acked',
  origin: O,
  version,
  ...(receipt ? { receipt: true as const } : {}),
});
const judged = (version: number, verdict: JournalVerdict): JournalRecord => ({
  k: 'judged',
  origin: O,
  version,
  verdict,
});
const reported = (version: number, verdict: JournalVerdict): JournalRecord => ({
  k: 'reported',
  origin: O,
  version,
  verdict,
});
const answered = (
  version: number,
  how: 'discard' | 'reauthor',
  replacement: number | null = null,
): JournalRecord => ({ k: 'answered', origin: O, version, how, replacement });
const born: JournalRecord = { k: 'born', origin: O };

function deepFreeze<T>(v: T): T {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const x of Object.values(v)) deepFreeze(x);
  }
  return v;
}

const roundTrip = (s: JournalState): unknown => JSON.parse(JSON.stringify(s));

/**
 * Folds the records one at a time over frozen inputs and checks, after every record, that the state is valid JSON
 * data and that folding on from its parsed copy gives the same next state. Returns every state, the initial first.
 */
function foldAll(
  recs: readonly JournalRecord[],
  from: JournalState = INITIAL_JOURNAL_STATE,
): JournalState[] {
  const states = [from];
  for (const r of recs) {
    expect(isJournalRecord(r)).toBe(true);
    const before = states[states.length - 1];
    const snapshot = JSON.stringify(before);
    const next = foldJournal(deepFreeze(before), deepFreeze(r));
    expect(JSON.stringify(before)).toBe(snapshot);
    const parsed = roundTrip(before);
    expect(isJournalState(parsed)).toBe(true);
    expect(roundTrip(foldJournal(parsed as JournalState, r))).toStrictEqual(
      roundTrip(next),
    );
    expect(isJournalState(roundTrip(next))).toBe(true);
    states.push(next);
  }
  return states;
}
const last = (recs: readonly JournalRecord[], from?: JournalState) => {
  const all = foldAll(recs, from);
  return all[all.length - 1];
};

const versions = (envs: readonly OpEnvelope[]) => envs.map((e) => e.version);

describe('session journal fold: origin and writes', () => {
  it('records the origin once; a second born changes nothing', () => {
    const s = last([born, { k: 'born', origin: 'other' }]);
    expect(s.origin).toBe(O);
    expect(s.entries).toEqual([]);
  });

  const throwsOn = (
    from: readonly JournalRecord[],
    r: JournalRecord,
    why: string,
  ) => {
    const s = deepFreeze(last(from));
    const snapshot = JSON.stringify(s);
    expect(isJournalRecord(r)).toBe(true);
    let thrown: unknown;
    try {
      foldJournal(s, deepFreeze(r));
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(Error);
    const msg = (thrown as Error).message;
    expect(msg).toContain(`a ${r.k} record`);
    expect(msg).toContain(why);
    expect(JSON.stringify(s)).toBe(snapshot);
  };

  it('throws on a write before born, naming the record', () => {
    throwsOn([], write(1), 'version 1: the journal has no origin yet');
  });

  it('throws on a seed before born, naming the record', () => {
    throwsOn([], seed(1), 'version 1: the journal has no origin yet');
  });

  it('throws on a write of another origin, naming the record', () => {
    const other: JournalRecord = {
      k: 'write',
      env: { ...envOf(2, [{ path: ['a'], epoch: 0 }]), origin: 'z' },
      intent: { raws: [], bump: false },
    };
    throwsOn(
      [born],
      other,
      `origin "z" version 2: the journal's origin is "c"`,
    );
  });

  it('throws on a seed of another origin, naming the record', () => {
    const other: JournalRecord = {
      k: 'seed',
      env: {
        ...envOf(2, [{ path: [], epoch: 0 }], { seed: true }),
        origin: 'z',
      },
      carried: [],
      conflicts: [],
    };
    throwsOn(
      [born],
      other,
      `origin "z" version 2: the journal's origin is "c"`,
    );
  });

  it('throws on a write with a version the state already holds, naming the record', () => {
    throwsOn(
      [born, write(1, 'a', 3)],
      write(1, 'b', 9),
      'version 1: the journal already holds a write of that version',
    );
  });

  it('throws on a seed with a version the state already holds, naming the record', () => {
    throwsOn(
      [born, write(1)],
      seed(1),
      'version 1: the journal already holds a write of that version',
    );
  });

  it('throws on a seed while a seed is pending, naming the record', () => {
    throwsOn(
      [born, adopted('e1', []), seed(1)],
      seed(2),
      'version 2: the seed of version 1 is still pending',
    );
  });

  for (const verdict of ['uncovered', 'citation', 'epoch-bump'] as const)
    it(`throws on a judged that gives a seed the conflict verdict ${verdict}, naming the record`, () => {
      throwsOn(
        [born, adopted('e1', []), seed(1)],
        judged(1, verdict),
        `version 1: a seed is never judged "${verdict}"`,
      );
    });

  it('a write of a version that settled and left the state is folded (a version is checked against what is held)', () => {
    const s = last([born, adopted('i1', []), write(1), acked(1), write(2)]);
    expect(versions(pendingEnvelopes(s))).toEqual([2]);
  });

  it('a write before the first adopted is unbound, counts toward the floor, and is bound by the first adopted', () => {
    const states = foldAll([born, write(1, 'a', 2), adopted('i1', [])]);
    const before = states[2];
    expect(before.entries[0].bind).toBeNull();
    expect(sendQueue(before)).toEqual([]);
    expect(floorAt(before, ['a'])).toBe(2);
    expect(before.versionHigh).toBe(1);
    expect(before.clockHigh).toEqual({ p: 1001, l: 0 });
    const after = states[3];
    expect(after.entries[0].bind).toEqual({
      lineage: 'L',
      instance: 'i1',
      index: 0,
    });
    expect(versions(sendQueue(after))).toEqual([1]);
    expect(floorAt(after, ['a'])).toBe(2);
  });

  it('a write recorded after an adopted is bound to the generation held, whatever its envelope says', () => {
    const s = last([born, adopted('i1', []), write(1)]);
    expect(s.entries[0].bind?.instance).toBe('i1');
    expect(isPendingWrite(s, O, 1)).toBe(true);
    expect(isPendingWrite(s, 'z', 1)).toBe(false);
  });

  it('a settled write leaves the state at the record that settles it', () => {
    const states = foldAll([
      born,
      adopted('i1', []),
      write(1, 'a', 4),
      acked(1),
    ]);
    expect(states[3].entries).toHaveLength(1);
    expect(states[4].entries).toEqual([]);
    expect(states[4].versionHigh).toBe(1);
    expect(floorAt(states[4], ['a'])).toBe(4);
    expect(restoreInput(states[4])).toEqual({
      envs: [],
      highWater: 1,
      clock: { p: 1001, l: 0 },
    });
  });

  it('settling records the state cannot place change nothing', () => {
    const base = last([
      born,
      adopted('i1', []),
      write(1),
      write(2, 'b', 2),
      judged(2, 'citation'),
      write(3),
      judged(3, 'schema'),
    ]);
    const unplaced: JournalRecord[] = [
      acked(9),
      { ...acked(1), origin: 'z' } as JournalRecord,
      acked(2),
      acked(3),
      judged(9, 'discarded'),
      answered(1, 'discard'),
      answered(3, 'reauthor', 4),
      answered(9, 'discard'),
      reported(1, 'discarded'),
      reported(2, 'citation'),
      reported(3, 'order'),
      reported(9, 'schema'),
    ];
    for (const r of unplaced)
      expect(roundTrip(last([r], base))).toStrictEqual(roundTrip(base));
  });
});

describe('session journal fold: floors', () => {
  it('an envelope with a generated clear counts at both paths, pending and acknowledged', () => {
    const rec: JournalRecord = {
      k: 'write',
      env: envOf(1, [
        { path: ['a'], epoch: 2, kind: 'clear' },
        { path: ['a', 'b'], epoch: 3 },
      ]),
      intent: {
        raws: [{ kind: 'set', path: ['a', 'b'], next: 1 }],
        bump: true,
      },
    };
    const states = foldAll([born, adopted('i1', []), rec, acked(1)]);
    for (const s of states.slice(3)) {
      expect(floorAt(s, ['a'])).toBe(2);
      expect(floorAt(s, ['a', 'b'])).toBe(3);
      expect(floorAt(s, ['b'])).toBe(0);
    }
  });

  it('a numeric segment and its string form are one path', () => {
    const s = last([born, adopted('i1', []), write(1, ['list', 0], 5)]);
    expect(floorAt(s, ['list', '0'])).toBe(5);
    expect(emissionFloorOf(s)(['list', 0])).toBe(5);
  });

  it('a receipt ack at an install of another generation raises no settled floor; the evidence stands', () => {
    const s = last([
      born,
      adopted('i1', []),
      write(1, 'a', 4),
      write(2, 'b', 6),
      adopted('i2', [{ path: ['a'], epoch: 4 }], 1),
      acked(1, true),
      acked(2, true),
    ]);
    expect(s.changed).toBe(true);
    expect(s.settled).toEqual([]);
    expect(floorAt(s, ['a'])).toBe(4);
    expect(floorAt(s, ['b'])).toBe(0);
  });

  it('a receipt ack at an install of the generation held raises the settled floor', () => {
    const s = last([
      born,
      adopted('i1', [{ path: ['x'], epoch: 1 }]),
      write(1, 'a', 4),
      adopted('i1'),
      acked(1, true),
    ]);
    expect(s.changed).toBe(false);
    expect(floorAt(s, ['a'])).toBe(4);
    expect(floorAt(s, ['x'])).toBe(1);
  });

  it('an adopted of the generation held keeps the evidence, even when it carries some', () => {
    const s = last([
      born,
      adopted('i1', [{ path: ['a'], epoch: 3 }]),
      adopted('i1', [{ path: ['b'], epoch: 7 }]),
    ]);
    expect(floorAt(s, ['a'])).toBe(3);
    expect(floorAt(s, ['b'])).toBe(0);
  });

  it('an adopted of another generation replaces the evidence and empties the settled floor', () => {
    const s = last([
      born,
      adopted('i1', [{ path: ['a'], epoch: 3 }]),
      write(1, 'b', 5),
      acked(1),
      adopted('i2', [{ path: ['c'], epoch: 2 }], 1),
    ]);
    expect(floorAt(s, ['a'])).toBe(0);
    expect(floorAt(s, ['b'])).toBe(0);
    expect(floorAt(s, ['c'])).toBe(2);
  });

  it('a pending write that continues into a new generation counts from that adopted on', () => {
    const s = last([
      born,
      adopted('i1', []),
      write(1, 'a', 4),
      adopted('i2', [], 1),
    ]);
    expect(floorAt(s, ['a'])).toBe(4);
    expect(s.entries[0].bind?.instance).toBe('i1');
    expect(versions(sendQueue(s))).toEqual([1]);
  });

  it('a judged write stops counting at its judged record', () => {
    const s = last([
      born,
      adopted('i1', []),
      write(1, 'a', 4),
      judged(1, 'epoch-bump'),
    ]);
    expect(floorAt(s, ['a'])).toBe(0);
    expect(pendingEnvelopes(s)).toEqual([]);
  });

  it('gives 0 at a path with no floor, and a non-negative integer everywhere', () => {
    const s = last([born, adopted('i1', []), write(1, 'a', 4)]);
    expect(floorAt(s, ['nowhere'])).toBe(0);
    expect(floorAt(s, [])).toBe(0);
    for (const p of [['a'], ['nowhere'], []])
      expect(Number.isSafeInteger(floorAt(s, p)) && floorAt(s, p) >= 0).toBe(
        true,
      );
  });
});

describe('session journal fold: the seed', () => {
  const opening = [
    born,
    adopted('i1', []),
    write(1, 'a', 2),
    write(2, 'b', 3),
    adopted('e1', []),
    seed(3, [1, 2], [], 1),
  ];

  it('a seed group: what the seed carries stops counting, an empty welcome empties the evidence', () => {
    const before = last([
      born,
      adopted('i1', [{ path: ['z'], epoch: 9 }]),
      write(1, 'a', 2),
    ]);
    expect(floorAt(before, ['z'])).toBe(9);
    const s = last(
      [
        write(2, 'b', 3),
        adopted('e1', []),
        seed(3, [1, 2], [], 1),
        write(4, 'a', 1),
      ],
      before,
    );
    expect(floorAt(s, ['z'])).toBe(0);
    expect(floorAt(s, ['a'])).toBe(1);
    expect(floorAt(s, ['b'])).toBe(0);
    expect(pendingSeed(s)?.env.version).toBe(3);
    expect(pendingSeed(s)?.schema).toBe(1);
    expect(parkedBySeed(s)).toEqual([1, 2, 4]);
    expect(versions(sendQueue(s))).toEqual([3]);
    expect(versions(restoreInput(s).envs)).toEqual([3, 4]);
    expect(versions(pendingEnvelopes(s))).toEqual([1, 2, 3, 4]);
  });

  it('a seed acknowledged with what it carries: the carried raise no settled floor, dependents go on', () => {
    const s = last([
      ...opening,
      write(4, 'a', 1),
      acked(3),
      acked(1),
      acked(2),
    ]);
    expect(pendingSeed(s)).toBeNull();
    expect(versions(pendingEnvelopes(s))).toEqual([4]);
    expect(versions(sendQueue(s))).toEqual([4]);
    expect(floorAt(s, ['a'])).toBe(1);
    expect(floorAt(s, ['b'])).toBe(0);
    expect(s.carried).toEqual([]);
  });

  it('a carried conflict is subsumed when its seed is acknowledged', () => {
    const s = last([
      born,
      adopted('i1', []),
      write(1, 'a', 2),
      judged(1, 'citation'),
      adopted('e1', []),
      seed(2, [], [1]),
    ]);
    expect(pendingSeed(s)?.conflicts).toEqual([1]);
    expect(heldConflicts(s).map((c) => c.env.version)).toEqual([1]);
    const done = last([acked(2), judged(1, 'subsumed')], s);
    expect(heldConflicts(done)).toEqual([]);
    expect(done.entries).toEqual([]);
  });

  it('a seed carrying a write refused compacting keeps it listed, also across a JSON round trip, until the write is subsumed', () => {
    const s = last([
      born,
      adopted('i1', []),
      write(1, 'a', 2),
      write(2, 'b', 0),
      judged(1, 'compacting'),
      judged(2, 'citation'),
      adopted('e1', []),
      seed(3, [], [1, 2]),
    ]);
    expect(pendingSeed(s)?.conflicts).toEqual([1, 2]);
    expect(s.seed?.conflicts).toEqual([1, 2]);
    const reread = roundTrip(s) as JournalState;
    expect(isJournalState(reread)).toBe(true);
    expect(pendingSeed(reread)?.conflicts).toEqual([1, 2]);
    expect(
      unstoredWrites(reread).map((u) => [u.env.version, u.verdict]),
    ).toEqual([[1, 'compacting']]);
    const done = last(
      [acked(3), judged(1, 'subsumed'), judged(2, 'subsumed')],
      reread,
    );
    expect(unstoredWrites(done)).toEqual([]);
    expect(done.entries).toEqual([]);
  });

  it('a seed whose listed write is dismissed or answered lists it no more', () => {
    const s = last([
      born,
      adopted('i1', []),
      write(1, 'a', 2),
      write(2, 'b', 0),
      judged(1, 'compacting'),
      judged(2, 'citation'),
      adopted('e1', []),
      seed(3, [], [1, 2]),
      reported(1, 'compacting'),
      answered(2, 'discard'),
    ]);
    expect(pendingSeed(s)?.conflicts).toEqual([]);
  });

  for (const verdict of ['seeded', 'order'] as const) {
    it(`a seed carrying a write refused compacting, judged ${verdict}: the lost seed still lists it`, () => {
      const s = last([
        born,
        adopted('i1', []),
        write(1, 'a', 2),
        judged(1, 'compacting'),
        adopted('e1', []),
        seed(2, [], [1]),
        judged(2, verdict),
      ]);
      expect(lostSeed(s)?.conflicts).toEqual([1]);
      expect(lostSeed(roundTrip(s) as JournalState)?.conflicts).toEqual([1]);
    });
  }

  for (const verdict of ['seeded', 'order'] as const) {
    it(`a seed judged ${verdict}: what it carried and its dependents are parked, and so is a later write`, () => {
      const lost = last([...opening, write(4, 'a', 1), judged(3, verdict)]);
      expect(pendingSeed(lost)).toBeNull();
      expect(lostSeed(lost)).toEqual({
        version: 3,
        parked: [1, 2, 4],
        conflicts: [],
      });
      expect(unstoredWrites(lost)).toEqual([]);
      const later = last([write(5, 'b', 0)], lost);
      expect(lostSeed(later)?.parked).toEqual([1, 2, 4, 5]);
      expect(sendQueue(later)).toEqual([]);
      expect(versions(restoreInput(later).envs)).toEqual([1, 2, 4, 5]);

      const snapshot = last(
        [
          adopted('j1', [{ path: ['q'], epoch: 1 }], 0),
          judged(1, 'discarded'),
          judged(5, 'discarded'),
          acked(4, true),
          judged(2, 'discarded'),
        ],
        later,
      );
      expect(lostSeed(snapshot)).toBeNull();
      expect(pendingEnvelopes(snapshot)).toEqual([]);
      expect(
        unstoredWrites(snapshot).map((u) => [u.env.version, u.verdict]),
      ).toEqual([
        [1, 'discarded'],
        [2, 'discarded'],
        [5, 'discarded'],
      ]);
      expect(floorAt(snapshot, ['q'])).toBe(1);
      expect(floorAt(snapshot, ['a'])).toBe(0);

      const reseed = last([adopted('e2', []), seed(6, [1, 2, 4, 5])], later);
      expect(lostSeed(reseed)).toBeNull();
      expect(pendingSeed(reseed)?.carried).toEqual([1, 2, 4, 5]);
      expect(parkedBySeed(reseed)).toEqual([1, 2, 4, 5]);
      expect(versions(sendQueue(reseed))).toEqual([6]);
      expect(floorAt(reseed, ['a'])).toBe(0);
    });
  }

  it("a seed superseded in its group: the new seed carries the old one's carried and dependents", () => {
    const s = last([
      ...opening,
      write(4, 'a', 1),
      adopted('e2', []),
      judged(3, 'superseded'),
      seed(5, [1, 2, 4]),
    ]);
    expect(pendingSeed(s)?.env.version).toBe(5);
    expect(pendingSeed(s)?.schema).toBe(0);
    expect(versions(pendingEnvelopes(s))).toEqual([1, 2, 4, 5]);
    expect(unstoredWrites(s)).toEqual([]);
    expect(floorAt(s, ['a'])).toBe(0);
  });
});

describe('session journal fold: conflicts and unstored', () => {
  const base = [
    born,
    adopted('i1', []),
    write(1, 'a', 2, true),
    write(2, 'b', 0),
  ];

  it('a conflict judged is held with its intent, and leaves at a discard', () => {
    const held = last([...base, judged(1, 'citation')]);
    expect(heldConflicts(held)).toEqual([
      {
        env: (base[2] as { env: OpEnvelope }).env,
        intent: { raws: [{ kind: 'set', path: ['a'], next: 1 }], bump: true },
        verdict: 'citation',
      },
    ]);
    expect(versions(pendingEnvelopes(held))).toEqual([2]);
    const done = last([answered(1, 'discard')], held);
    expect(heldConflicts(done)).toEqual([]);
    expect(done.entries.map((e) => e.env.version)).toEqual([2]);
  });

  it('a conflict re-authored leaves with its replacement write recorded in the same group', () => {
    const s = last([
      ...base,
      judged(1, 'uncovered'),
      answered(1, 'reauthor', 3),
      write(3, 'a', 0, true),
    ]);
    expect(heldConflicts(s)).toEqual([]);
    expect(versions(pendingEnvelopes(s))).toEqual([2, 3]);
  });

  it('an entry of unstored is opened by its judged and closed by reported with the same verdict', () => {
    const open = last([...base, judged(2, 'schema'), judged(1, 'compacting')]);
    expect(unstoredWrites(open).map((u) => [u.env.version, u.verdict])).toEqual(
      [
        [1, 'compacting'],
        [2, 'schema'],
      ],
    );
    const wrong = last([reported(2, 'compacting')], open);
    expect(unstoredWrites(wrong)).toHaveLength(2);
    const closed = last([reported(2, 'schema')], open);
    expect(unstoredWrites(closed).map((u) => u.env.version)).toEqual([1]);
    expect(closed.entries.map((e) => e.env.version)).toEqual([1]);
  });

  it('a write judged incompatible is listed with that verdict, survives a JSON round trip, and is dismissed by reported', () => {
    const states = foldAll([...base, judged(2, 'incompatible')]);
    const open = states[states.length - 1];
    expect(unstoredWrites(open).map((u) => [u.env.version, u.verdict])).toEqual(
      [[2, 'incompatible']],
    );
    expect(heldConflicts(open)).toEqual([]);
    expect(versions(pendingEnvelopes(open))).toEqual([1]);
    const parsed = roundTrip(open);
    expect(isJournalState(parsed)).toBe(true);
    expect(unstoredWrites(parsed as JournalState)).toEqual(
      unstoredWrites(open),
    );
    const wrong = last([reported(2, 'discarded')], parsed as JournalState);
    expect(unstoredWrites(wrong)).toHaveLength(1);
    const closed = last([reported(2, 'incompatible')], parsed as JournalState);
    expect(unstoredWrites(closed)).toEqual([]);
    expect(closed.entries.map((e) => e.env.version)).toEqual([1]);
    expect(
      isJournalRecord({
        k: 'judged',
        origin: O,
        version: 1,
        verdict: 'incompatible',
      }),
    ).toBe(true);
  });

  it('a verdict that is neither a conflict nor unstored drops the write at once', () => {
    const s = last([...base, judged(2, 'subsumed')]);
    expect(s.entries.map((e) => e.env.version)).toEqual([1]);
  });

  it("a seed's own outcome is never listed", () => {
    const s = last([born, adopted('e1', []), seed(1), judged(1, 'order')]);
    expect(unstoredWrites(s)).toEqual([]);
    expect(s.entries).toEqual([]);
  });
});

describe('session journal validators', () => {
  const good = [
    born,
    write(1),
    seed(2, [1], [], 3),
    adopted('i', [{ path: ['a', 0], epoch: 1 }]),
    adopted('i'),
    acked(1),
    acked(1, true),
    judged(1, 'fenced'),
    answered(1, 'reauthor', 2),
    answered(1, 'discard'),
    reported(1, 'discarded'),
  ];

  it('accepts every record kind', () => {
    for (const r of good) expect(isJournalRecord(r)).toBe(true);
    for (const r of good)
      expect(isJournalRecord(JSON.parse(JSON.stringify(r)))).toBe(true);
  });

  it('accepts every record kind as plain objects of another realm', () => {
    const foreignObject = Object.create(null) as object;
    const foreign = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(foreign);
      if (typeof value !== 'object' || value === null) return value;
      const copy = Object.create(foreignObject) as Record<string, unknown>;
      for (const [k, v] of Object.entries(value)) copy[k] = foreign(v);
      return copy;
    };
    for (const r of good) {
      const copy = foreign(r);
      expect(Object.getPrototypeOf(copy)).not.toBe(Object.prototype);
      expect(isJournalRecord(copy)).toBe(true);
    }
  });

  it.each<[string, unknown]>([
    ['a non-object', 'born'],
    ['null', null],
    ['an array', [born]],
    [
      'a class instance',
      new (class {
        k = 'born';
        origin = O;
      })(),
    ],
    ['an unknown tag', { k: 'birth', origin: O }],
    ['an extra field', { ...born, at: 1 }],
    ['a missing field', { k: 'born' }],
    ['an empty origin', { k: 'born', origin: '' }],
    [
      'a write without intent',
      { k: 'write', env: envOf(1, [{ path: ['a'], epoch: 0 }]) },
    ],
    [
      'a write whose envelope is malformed',
      {
        ...write(1),
        env: { ...envOf(1, [{ path: ['a'], epoch: 0 }]), version: 0 },
      },
    ],
    [
      'a write with a seed mark',
      { ...write(1), env: envOf(1, [{ path: [], epoch: 0 }], { seed: true }) },
    ],
    [
      'a write with an infinite epoch',
      { ...write(1), env: envOf(1, [{ path: ['a'], epoch: Infinity }]) },
    ],
    [
      'an adopted whose evidence has a negative epoch',
      { k: 'adopted', gen: gen('i'), evidence: [{ path: ['a'], epoch: -0.5 }] },
    ],
    [
      'a write with a mistyped bump',
      { ...write(1), intent: { raws: [], bump: 1 } },
    ],
    [
      'a write whose intent has an extra field',
      { ...write(1), intent: { raws: [], bump: false, x: 1 } },
    ],
    [
      'a seed without its mark',
      { ...seed(1), env: envOf(1, [{ path: [], epoch: 0 }]) },
    ],
    ['a seed with a mistyped carried', { ...seed(1), carried: ['1'] }],
    ['a seed with a negative schema', { ...seed(1), schema: -1 }],
    [
      'an adopted with a mistyped index',
      { k: 'adopted', gen: { ...gen('i'), index: '0' } },
    ],
    [
      'an adopted whose generation has an extra field',
      { k: 'adopted', gen: { ...gen('i'), seq: 1 } },
    ],
    [
      'an adopted with malformed evidence',
      { k: 'adopted', gen: gen('i'), evidence: [{ path: 'a', epoch: 1 }] },
    ],
    ['an acked with version 0', { k: 'acked', origin: O, version: 0 }],
    [
      'an acked with receipt false',
      { k: 'acked', origin: O, version: 1, receipt: false },
    ],
    [
      'a judged with an unknown verdict',
      { k: 'judged', origin: O, version: 1, verdict: 'refused' },
    ],
    ['a reported with no verdict', { k: 'reported', origin: O, version: 1 }],
    [
      'an answered re-author with no replacement',
      answered(1, 'reauthor', null),
    ],
    ['an answered discard with a replacement', answered(1, 'discard', 2)],
    [
      'an answered with an unknown answer',
      { k: 'answered', origin: O, version: 1, how: 'drop', replacement: null },
    ],
  ])('refuses %s', (_, v) => {
    expect(isJournalRecord(v)).toBe(false);
  });

  it('accepts a floor of any finite epoch that is not negative, and floorAt gives it back; a write only at an epoch the wire takes', () => {
    const s = last([
      born,
      adopted('i', [{ path: ['a'], epoch: 0.5 }]),
      write(1, 'b', 1),
    ]);
    expect(floorAt(s, ['a'])).toBe(0.5);
    expect(floorAt(s, ['b'])).toBe(1);
    expect(isJournalRecord(write(1, 'b', 1))).toBe(true);
    expect(isJournalRecord(write(1, 'b', 1.5))).toBe(false);
    const settled = {
      ...(roundTrip(s) as Record<string, unknown>),
      settled: [{ path: ['c'], epoch: 2.25 }],
    };
    expect(isJournalState(settled)).toBe(true);
    expect(floorAt(settled as unknown as JournalState, ['c'])).toBe(2.25);
  });

  const state = last([
    born,
    adopted('i', [{ path: ['a'], epoch: 1 }]),
    write(1, 'a', 2),
    write(2),
    judged(2, 'citation'),
    adopted('e', []),
    seed(3, [1], [2]),
  ]);

  it('accepts a folded state and its JSON copy', () => {
    expect(isJournalState(state)).toBe(true);
    expect(isJournalState(roundTrip(state))).toBe(true);
    expect(isJournalState(INITIAL_JOURNAL_STATE)).toBe(true);
  });

  const mutate = (f: (s: Record<string, unknown>) => void): unknown => {
    const s = roundTrip(state) as Record<string, unknown>;
    f(s);
    return s;
  };
  it.each<[string, unknown]>([
    ['an extra field', mutate((s) => (s['extra'] = 1))],
    ['a missing field', mutate((s) => delete s['lost'])],
    ['an undefined field', mutate((s) => (s['lost'] = undefined))],
    ['a mistyped high-water', mutate((s) => (s['versionHigh'] = '3'))],
    ['a mistyped clock', mutate((s) => (s['clockHigh'] = 3))],
    ['a mistyped bit', mutate((s) => (s['changed'] = 0))],
    [
      'an entry with an unknown verdict',
      mutate(
        (s) =>
          ((s['entries'] as Record<string, unknown>[])[1]['verdict'] =
            'refused'),
      ),
    ],
    [
      'an entry with an extra field',
      mutate((s) => ((s['entries'] as Record<string, unknown>[])[0]['x'] = 1)),
    ],
    [
      'a seed entry with an intent',
      mutate(
        (s) =>
          ((s['entries'] as Record<string, unknown>[])[2]['intent'] = {
            raws: [],
            bump: false,
          }),
      ),
    ],
    [
      'a write entry without intent',
      mutate(
        (s) =>
          ((s['entries'] as Record<string, unknown>[])[0]['intent'] = null),
      ),
    ],
    [
      'a seed slot without schema',
      mutate((s) => delete (s['seed'] as Record<string, unknown>)['schema']),
    ],
    [
      'a lost slot of the wrong shape',
      mutate((s) => (s['lost'] = { version: 1 })),
    ],
    [
      'evidence with a negative epoch',
      mutate((s) => (s['evidence'] = [{ path: ['a'], epoch: -1 }])),
    ],
    [
      'evidence with an epoch that is not a number',
      mutate((s) => (s['evidence'] = [{ path: ['a'], epoch: NaN }])),
    ],
    [
      'a settled floor with an infinite epoch',
      mutate((s) => (s['settled'] = [{ path: ['a'], epoch: Infinity }])),
    ],
    ['a Map in place of a list', mutate((s) => (s['carried'] = new Map()))],
    [
      'a list with an undefined inside',
      mutate((s) => (s['carried'] = [undefined])),
    ],
    ['an array', [state]],
    ['null', null],
  ])('refuses a state with %s', (_, v) => {
    expect(isJournalState(v)).toBe(false);
  });
});
