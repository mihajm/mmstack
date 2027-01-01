// The judges of `testing/array-stamps.model.ts`: what they must call, what they let pass, and what they
// once found in the fold. A wrong result is put in by hand, so nothing here rests on what the fold does.
import { afterEach, describe, expect, it } from 'vitest';
import {
  ab,
  ABSENT,
  at,
  breaks,
  by,
  BY_ID,
  drop,
  EXCUSES,
  finalOf,
  flaws,
  HIDDEN,
  judge,
  list,
  LIST,
  play,
  POSITION,
  raw,
  withheld,
  type Act,
  type Entry,
  type Excuse,
  type Policy,
  type Step,
  type World,
} from './testing/array-stamps.model';

const BUMP = { bump: true };
const add = (i: number, id: number): Act =>
  list((rows) => [...rows.slice(0, i), { id }, ...rows.slice(i)]);
const box = (...ids: number[]): Act =>
  raw(['box'], { list: ids.map((id) => ({ id, a: id })) });
const turn = list((rows) => [...rows].reverse());
const edits = (n: number) =>
  Array.from({ length: n }, (_, id) => ({ id, p: { x: 0, y: 0 } }));

/** What is said when `shown` were the end of the history. */
const says = (w: World, shown: unknown): string | null =>
  breaks(w, new Set(w.log.keys()), shown, finalOf(w));
/** The history with another list sent by write `k`. */
const sending = (w: World, k: number, sent: unknown): World => ({
  ...w,
  log: w.log.map((x, i): Entry => (i === k ? { ...x, sent } : x)),
});

type Wrong = readonly [
  name: string,
  policy: Policy,
  base: unknown,
  steps: readonly Step[],
  /** The end, or with `sent` what the last write sent. */
  shown: unknown,
  said: string,
  sent?: 'sent',
];
const isCalled = ([, policy, base, steps, shown, said, sent]: Wrong): void => {
  const w = play(policy, base, steps);
  const last = steps.length - 1;
  expect(sent ? judge(sending(w, last, shown)) : says(w, shown)).toContain(
    said,
  );
};

/** Losses the judges once let through. */
const HOLES: readonly Wrong[] = [
  ...[POSITION, BY_ID].map((policy): Wrong => [
    `a bystander answers for nothing, by ${policy.by}`,
    policy,
    ab(2),
    [
      by('A', [], at(0, 'a')),
      by('C', [0], at(1, 'b')),
      by('B', [], at(1, 'a')),
    ],
    [
      { id: 0, a: 0, b: 0 },
      { id: 1, a: 102, b: 101 },
    ],
    'lost: write 0',
  ]),
  [
    'a write that lost whole answers for nothing',
    BY_ID,
    ab(2),
    [
      by('A', [], at(0, 'a')),
      by('B', [0], at(0, 'a', ABSENT)),
      by('C', [0], at(1, 'b'), BUMP),
    ],
    [
      { id: 0, a: 0, b: 0 },
      { id: 1, a: 0, b: 102 },
    ],
    'lost: write 0',
  ],
  ...[POSITION, BY_ID].map((policy): Wrong => [
    `a field of the start that was removed is back, by ${policy.by}`,
    policy,
    edits(1),
    [by('A', [], at(0, 'p.x', ABSENT)), by('B', [], at(0, 'a'))],
    [{ id: 0, a: 101, p: { x: 0, y: 0 } }],
    'came back: write -1, row',
  ]),
  [
    'a field of the start is gone and nobody removed it',
    POSITION,
    edits(1),
    [by('A', [], at(0, 'a'))],
    [{ id: 0, a: 100, p: { x: 0 } }],
    'lost: write -1, row #0 p.y',
  ],
  [
    'an empty record is gone',
    POSITION,
    [
      { id: 0, p: 0 },
      { id: 1, p: 0 },
    ],
    [by('A', [], at(0, 'p', {})), by('B', [], at(1, 'p'))],
    [{ id: 0 }, { id: 1, p: 101 }],
    'lost: write 0, row #0 p',
  ],
  [
    'an empty record put where nothing was is gone',
    BY_ID,
    ab(1),
    [by('A', [], at(0, 'p', {})), by('B', [], at(0, 'a'))],
    [{ id: 0, a: 101, b: 0 }],
    'lost: write 0, row 0 p',
  ],
  [
    'a record that was emptied is gone',
    BY_ID,
    [{ id: 0, p: { x: 0 } }],
    [by('A', [], at(0, 'p.x', ABSENT)), by('B', [], at(0, 'a'))],
    [{ id: 0, a: 101 }],
    'lost: write -1, row 0 p',
  ],
  [
    'rows by position changed places',
    POSITION,
    ab(2),
    [by('A', [], at(0, 'a')), by('B', [], at(1, 'a'))],
    [
      { id: 1, a: 101, b: 0 },
      { id: 0, a: 100, b: 0 },
    ],
    'write',
  ],
  [
    'rows by identity changed places',
    BY_ID,
    ab(2),
    [by('A', [], at(0, 'a')), by('B', [], at(1, 'a'))],
    [
      { id: 1, a: 101, b: 0 },
      { id: 0, a: 100, b: 0 },
    ],
    'in an order nobody had',
  ],
  [
    'a list shows where a delete won',
    BY_ID,
    ab(1),
    [by('A', [], at(0, 'a')), by('B', [0], raw(LIST, ABSENT))],
    [{ id: 0, a: 100, b: 0 }],
    'where the list is gone',
  ],
  [
    'a value nobody wrote',
    BY_ID,
    ab(1),
    [by('A', [], at(0, 'a'))],
    [{ id: 0, a: 100, b: 0, c: 7 }],
    'nobody wrote: write -1, row 0 c',
  ],
  [
    'a clear of an override stands for what it clears',
    BY_ID,
    ab(2),
    [
      by('A', [], at(0, 'a'), BUMP),
      by('B', [], at(1, 'b')),
      by('A', [0], box(7)),
    ],
    [
      { id: 0, a: 0, b: 0 },
      { id: 1, a: 0, b: 101 },
    ],
    'write 2, row 7',
  ],
  [
    'a commit brings back an edit that an override had taken away',
    BY_ID,
    edits(1),
    [
      by('A', [], at(0, 'p.x')),
      by('B', [], at(0, 'a'), BUMP),
      by('B', [0, 1], at(0, 'b'), { fork: [0] }),
    ],
    [{ id: 0, p: { x: 100, y: 0 }, a: 101, b: 102 }],
    'brought back: row 0 p.x',
    'sent',
  ],
  [
    'of two rows with one key the earlier edit shows',
    BY_ID,
    [
      { id: 5, a: 0 },
      { id: 5, a: 1 },
    ],
    [by('A', [], drop(0)), by('B', [], at(1, 'a'))],
    [{ id: 5, a: 1 }],
    'rows of key 5',
  ],
  ...[POSITION, BY_ID].flatMap((policy): Wrong[] => [
    [
      `a commit leaves out what its author was shown, by ${policy.by}`,
      policy,
      ab(1),
      [by('A', [], at(0, 'a')), by('B', [0], at(0, 'b'), { fork: [] })],
      [{ id: 0, a: 0, b: 101 }],
      'is not what its fork and its author had, lost: write 0',
      'sent',
    ],
    [
      `a commit brings back what was removed since, by ${policy.by}`,
      policy,
      ab(1),
      [by('A', [], at(0, 'a', ABSENT)), by('B', [0], at(0, 'b'), { fork: [] })],
      [{ id: 0, a: 0, b: 101 }],
      'is not what its fork and its author had, came back: write -1',
      'sent',
    ],
    [
      `a commit leaves out the later of two edits its fork had not met, by ${policy.by}`,
      policy,
      ab(1),
      [
        by('A', [], at(0, 'a')),
        by('B', [], at(0, 'a')),
        by('C', [0, 1], at(0, 'b'), { fork: [] }),
      ],
      [{ id: 0, a: 0, b: 102 }],
      'lost: write 0',
      'sent',
    ],
  ]),
];

/** For each excuse a history that needs it, and beside it one with a wrong end that it must not excuse. */
const ALLOWED: Readonly<
  Record<
    Excuse,
    {
      readonly needs: readonly [Policy, unknown, readonly Step[]];
      readonly not: Wrong;
    }
  >
> = {
  'another shape': {
    needs: [POSITION, ab(2), [by('A', [], at(1, 'a')), by('B', [], drop(0))]],
    not: [
      'no shape changed',
      POSITION,
      ab(2),
      [by('A', [], at(1, 'a')), by('B', [], at(0, 'b'))],
      [
        { id: 0, a: 0, b: 101 },
        { id: 1, a: 0, b: 0 },
      ],
      'lost: write 0',
    ],
  },
  'an override': {
    needs: [
      BY_ID,
      ab(1),
      [by('A', [], at(0, 'a')), by('B', [], at(0, 'b'), BUMP)],
    ],
    not: [
      'the override had met the edit',
      BY_ID,
      ab(1),
      [by('A', [], at(0, 'a')), by('B', [0], at(0, 'b'), BUMP)],
      [{ id: 0, a: 0, b: 101 }],
      'lost: write 0',
    ],
  },
  'the later of a list and what is no list': {
    needs: [
      BY_ID,
      ab(1),
      [by('A', [], at(0, 'a')), by('B', [], raw(LIST, ABSENT))],
    ],
    not: [
      'the edit is the later one',
      BY_ID,
      ab(1),
      [by('A', [], raw(LIST, ABSENT)), by('B', [], at(0, 'a'))],
      ABSENT,
      'shows no list',
    ],
  },
  'a list over what holds it': {
    needs: [BY_ID, ab(1), [by('A', [], box(7)), by('B', [], at(0, 'a'))]],
    not: [
      'the list was written by who had met what holds it',
      BY_ID,
      ab(1),
      [by('A', [], box(7, 8)), by('B', [0], at(0, 'b'))],
      [{ id: 7, a: 7, b: 101 }],
      'lost: write 0, row 8',
    ],
  },
  'the later of two that hold it': {
    needs: [BY_ID, ab(1), [by('A', [], box(7)), by('B', [], box(8))]],
    not: [
      'the earlier one shows',
      BY_ID,
      ab(1),
      [by('A', [], box(7)), by('B', [], box(8))],
      [{ id: 7, a: 7 }],
      'lost',
    ],
  },
  'another list': {
    needs: [
      BY_ID,
      ab(1),
      [by('A', [], box(7)), by('A', [0], at(0, 'a'), { fork: [] })],
    ],
    not: [
      'the row was put into the list, not there with it',
      BY_ID,
      ab(1),
      [by('A', [], add(0, 7)), by('B', [], at(0, 'a'))],
      [{ id: 0, a: 101, b: 0 }],
      'lost: write 0, row 7',
    ],
  },
  'the list was gone': {
    needs: [
      BY_ID,
      ab(2),
      [by('A', [], raw(LIST, ABSENT)), by('B', [0], at(0, 'a'), { fork: [] })],
    ],
    not: [
      'only a row was gone',
      BY_ID,
      ab(2),
      [by('A', [], drop(1)), by('B', [0], at(0, 'a'), { fork: [] })],
      [
        { id: 0, a: 101, b: 0 },
        { id: 1, a: 0, b: 0 },
      ],
      'came back: write -1, row 1',
      'sent',
    ],
  },
  'a commit that takes the list away': {
    needs: [
      BY_ID,
      ab(1),
      [
        by('A', [], add(0, 7)),
        by('B', [0], raw(LIST, ABSENT), { fork: [] }),
        by(
          'C',
          [0, 1],
          list(() => [{ id: 8 }]),
        ),
      ],
    ],
    not: [
      'it takes one row away',
      BY_ID,
      ab(1),
      [by('A', [], add(0, 7)), by('B', [0], drop(0), { fork: [] })],
      [],
      'lost: write 0, row 7',
      'sent',
    ],
  },
  'kept as those had it who kept it': {
    needs: [BY_ID, ab(1), [by('A', [], at(0, 'a')), by('B', [], drop(0))]],
    not: [
      'who removed the row had met the edit',
      BY_ID,
      ab(2),
      [by('A', [], at(0, 'a')), by('B', [0], drop(0)), by('C', [], at(1, 'a'))],
      [
        { id: 0, a: 100, b: 0 },
        { id: 1, a: 102, b: 0 },
      ],
      'came back',
    ],
  },
  'went with a later one': {
    needs: [
      BY_ID,
      ab(2),
      [
        by('A', [], at(0, 'a')),
        by('B', [], at(0, 'a')),
        by('C', [0, 1], at(1, 'b')),
        by('D', [1], at(0, 'a', ABSENT)),
      ],
    ],
    not: [
      'nobody was shown the later one in its place',
      BY_ID,
      ab(2),
      [
        by('A', [], at(0, 'a')),
        by('B', [], at(0, 'a')),
        by('D', [1], at(0, 'a', ABSENT)),
      ],
      [
        { id: 0, b: 0 },
        { id: 1, a: 0, b: 0 },
      ],
      'lost: write 0',
    ],
  },
  'stays lost': {
    needs: [
      BY_ID,
      ab(2),
      [
        by('A', [], at(0, 'a'), BUMP),
        by('B', [], at(1, 'b')),
        by('C', [0, 1], at(0, 'b')),
      ],
    ],
    not: [
      'another override still has it',
      BY_ID,
      ab(1),
      [
        by('C', [], at(0, 'a')),
        by('B', [], at(0, 'b'), BUMP),
        by('C', [0], at(0, 'p'), BUMP),
        by('D', [0, 1], add(1, 7)),
      ],
      [{ id: 0, a: 0, b: 101, p: 102 }, { id: 7 }],
      'though a list in force has it, by "an override": write 0',
    ],
  },
  'laid over': {
    needs: [
      BY_ID,
      ab(1),
      [by('A', [], raw([...LIST, 0, 'a'], 100)), by('B', [], at(0, 'a'))],
    ],
    not: [
      'the list had taken the index write in',
      BY_ID,
      ab(1),
      [by('A', [], raw([...LIST, 0, 'a'], 100)), by('B', [0], at(0, 'a'))],
      [{ id: 0, a: 100, b: 0 }],
      'write 1, row 0 a',
    ],
  },
  'a slot, not a row': {
    needs: [
      BY_ID,
      ab(3),
      [by('A', [], raw([...LIST, 1, 'a'], 100)), by('B', [], drop(0))],
    ],
    not: [
      'no row had moved',
      BY_ID,
      ab(3),
      [by('A', [], raw([...LIST, 1, 'a'], 100)), by('B', [], at(0, 'b'))],
      [
        { id: 0, a: 0, b: 101 },
        { id: 1, a: 0, b: 0 },
        { id: 2, a: 100, b: 0 },
      ],
      'row 2 a',
    ],
  },
  'an epoch that ended': {
    needs: [
      BY_ID,
      ab(1),
      [
        by('B', [], raw([...LIST, 0, 'a'], 100), BUMP),
        by('B', [0], at(0, 'b')),
        by('C', [0, 1], at(0, 'a'), { fork: [] }),
      ],
    ],
    not: [
      'no list had taken it in',
      BY_ID,
      ab(1),
      [by('B', [], raw([...LIST, 0, 'a'], 100), BUMP), by('C', [], at(0, 'a'))],
      [{ id: 0, a: 101, b: 0 }],
      'lost: write 0',
    ],
  },
  'a later order': {
    needs: [BY_ID, ab(2), [by('A', [], turn), by('B', [], add(1, 7))]],
    not: [
      'the later list had met the order',
      BY_ID,
      ab(2),
      [by('A', [], turn), by('B', [0], at(0, 'a'))],
      [
        { id: 0, a: 0, b: 0 },
        { id: 1, a: 101, b: 0 },
      ],
      'in an order nobody had',
    ],
  },
  'two rows with one key': {
    needs: [
      BY_ID,
      [
        { id: 5, a: 0 },
        { id: 5, a: 1 },
      ],
      [by('A', [], drop(0)), by('B', [], at(1, 'a'))],
    ],
    not: [
      'the rows are of neither side',
      BY_ID,
      [
        { id: 5, a: 0 },
        { id: 5, a: 1 },
      ],
      [by('A', [], drop(0)), by('B', [], at(1, 'a'))],
      [
        { id: 5, a: 0 },
        { id: 5, a: 1 },
      ],
      "no side's rows",
    ],
  },
  'each had met what the other shows': {
    needs: [
      BY_ID,
      ab(2),
      [
        by('B', [], at(1, 'a')),
        by('C', [], at(1, 'a')),
        by('A', [1], drop(1)),
        by('B', [0], at(1, 'b')),
        by('A', [0, 1, 2], at(0, 'b')),
        by('C', [0, 1, 3], at(0, 'a')),
      ],
    ],
    not: [
      'one of the two had not met the other',
      BY_ID,
      ab(2),
      [
        by('B', [], at(1, 'a')),
        by('C', [], at(1, 'a')),
        by('A', [1], drop(1)),
        by('B', [0], at(1, 'b')),
        by('A', [0, 1, 2], at(0, 'b')),
        by('C', [1], at(0, 'a')),
      ],
      [
        { id: 0, a: 105, b: 104 },
        { id: 1, a: 101, b: 103 },
      ],
      'came back over: write 0',
    ],
  },
  'what is left when the rest went': {
    needs: [
      POSITION,
      ab(1),
      [
        by('C', [], at(0, 'a')),
        by('C', [0], add(1, 7)),
        by('C', [0, 1], at(0, 'p', {}), { fork: [] }),
        by('A', [0], at(0, 'p', {})),
      ],
    ],
    not: [
      'the edit has gone nowhere',
      BY_ID,
      edits(1),
      [by('A', [], at(0, 'p')), by('B', [], at(0, 'a'))],
      [{ id: 0, a: 101, p: { x: 0, y: 0 } }],
      'lost: write 0',
    ],
  },
  'its own list under a commit': {
    needs: [
      BY_ID,
      ab(1),
      [
        by('B', [], at(0, 'a')),
        by('A', [], at(0, 'b')),
        by('A', [0], box(7), { fork: [0] }),
      ],
    ],
    not: [
      'the list beneath is of somebody else',
      BY_ID,
      ab(1),
      [
        by('B', [], at(0, 'a')),
        by('C', [], at(0, 'b')),
        by('A', [0, 1], box(7), { fork: [0] }),
      ],
      [{ id: 7, a: 7 }],
      'lost',
    ],
  },
  'up to a later write': {
    needs: [
      BY_ID,
      ab(1),
      [
        by('A', [], at(0, 'a')),
        by('B', [], at(0, 'b'), BUMP),
        by('C', [0], at(0, 'p'), BUMP),
        by('A', [0, 1], add(1, 7)),
      ],
    ],
    not: [
      'who writes had not made the edit',
      BY_ID,
      ab(1),
      [
        by('A', [], at(0, 'a')),
        by('B', [], at(0, 'b'), BUMP),
        by('C', [0], at(0, 'p'), BUMP),
        by('D', [0, 1], add(1, 7)),
      ],
      [{ id: 0, a: 0, b: 101, p: 102 }, { id: 7 }],
      'though a list in force has it, by "an override": write 0',
    ],
  },
  'went with a later one, though a list has it': {
    needs: [
      BY_ID,
      [{ id: 0 }],
      [
        by('C', [], at(0, 'p')),
        by('A', [], at(0, 'p', { y: 1 })),
        by('B', [0, 1], at(0, 'p', {}), { fork: [] }),
        by('A', [1], at(0, 'b')),
      ],
    ],
    not: [
      'nobody wrote the list with both met',
      BY_ID,
      [{ id: 0 }],
      [
        by('C', [], at(0, 'p')),
        by('A', [], at(0, 'p', { y: 1 })),
        by('B', [0], at(0, 'p', {})),
        by('A', [1], at(0, 'b')),
      ],
      [{ id: 0, p: {}, b: 103 }],
      'lost: write 1',
    ],
  },
};

describe('the judges of the array stamps', () => {
  afterEach(() => {
    withheld.clear();
    flaws.clear();
  });

  it.each(HOLES.map((x) => [x[0], x] as const))('call: %s', (_, wrong) => {
    const [, policy, base, steps] = wrong;
    expect(judge(play(policy, base, steps))).toBeNull();
    isCalled(wrong);
  });

  it.each(HIDDEN.map((x) => [x[0], x] as const))(
    'call what a list that lost would take away: %s',
    (_, [, policy, base, steps]) => {
      expect(judge(play(policy, base, steps))).toBeNull();
      flaws.add('a list that lost says what was met');
      expect(judge(play(policy, base, steps))).toContain(
        'lost, though a list in force has it',
      );
    },
  );

  it.each(EXCUSES)('let pass, and no more: %s', (name) => {
    const { needs, not } = ALLOWED[name];
    const w = play(...needs);
    expect(judge(w)).toBeNull();
    withheld.add(name);
    expect(judge(w)).not.toBeNull();
    withheld.clear();
    isCalled(not);
  });
});
