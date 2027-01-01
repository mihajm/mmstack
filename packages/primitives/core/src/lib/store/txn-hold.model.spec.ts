import { describe, expect, it, vi } from 'vitest';
import {
  ONE_KEY,
  content,
  type Act,
  add,
  all,
  asIfNever,
  BESIDE,
  both,
  BUMPED,
  cell,
  CONTAINER,
  COPIED,
  COVERED,
  DEEPER,
  DROPPED,
  EACH_OTHER,
  type Enough,
  every,
  EXTRA,
  ITEM_KINDS,
  faultsOf,
  FIELDS,
  FOREIGN,
  HIDDEN,
  type Kinds,
  KINDS,
  type Lost,
  MET,
  MORE,
  MOVES,
  NEVER,
  NOT_HELD,
  NOT_KEPT,
  NOT_LEFT,
  NOT_THERE,
  NOT_TOLD,
  NOT_READ_BACK,
  NOT_WRITTEN,
  nth,
  ORDER,
  OVER_NAMED,
  OWN_OVER,
  played,
  PUT_BACK,
  type Rec,
  RETURNS,
  RENAMES,
  row,
  ROW_GONE,
  ROW_BACK,
  rowIds,
  RULES,
  type Rules,
  Scene,
  set,
  type Setup,
  SHOWN_LOST,
  SILENT,
  SINCE,
  STAYED,
  SMALL,
  STUCK,
  sweep,
  TAKEN_LATER,
  type Tally,
  tally,
  THROUGH,
  TWICE,
  TWO_ROWS,
  UNMADE,
  UNREAD,
  UNSAID,
  UNTRUE,
  type Val,
  WAITED,
  type Who,
  WITH_IT,
  type Write,
} from './testing/txn-hold.model';

vi.setConfig({ testTimeout: 600_000 });

// The rules, the promises and the model are in `testing/txn-hold.model.ts`; here are its histories.

const by = (
  at: Who,
  w: Write,
  txn?: number,
  more: { bump?: boolean; scoped?: boolean; now?: boolean } = {},
): Act => ({ t: 'write', at, w, txn, ...more });
const take = (at: Who, from: Who, now?: boolean): Act => ({
  t: 'take',
  at,
  from,
  now,
});
const hydrate = (at: Who, from: Who, now?: boolean): Act => ({
  t: 'hydrate',
  at,
  from,
  now,
});
const over = (t: 'end' | 'abort', txn: number, at: Who = 'A'): Act => ({
  t,
  at,
  txn,
});

// ── the acceptance case ─────────────────────────────────────────────────────

/**
 * The transaction edits row a; a peer changes the rows; the user ticks row b. By name: what the
 * user sees and what the peer has while the transaction is open; both documents and the live
 * writes of A and of B after an abort; the same after a good end, with the envelopes sent for it.
 */
type Accepted = readonly [
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  number,
];
const EARLY = ', tick sent before it arrives';
const WHOLE = ', tick by whole-array set';
/**
 * Under a key, where the peer removes a: at a good end the edit is published and the fold decides,
 * so the row is back where its author had it, edited, in one envelope. The screens while the
 * transaction is open, and all of an abort, are as with the other side of the choice.
 */
const KEYED: readonly Accepted[] = [
  [
    'append',
    'a(T) b(+) P',
    'a b(+) P',
    'a b(+) P',
    'A/A',
    'a(T) b(+) P',
    'A/A',
    1,
  ],
  [
    'prepend',
    'a(T) P b(+)',
    'a P b(+)',
    'a P b(+)',
    'A/A',
    'a(T) P b(+)',
    'A/A',
    1,
  ],
  [
    'insert first',
    'P a(T) b(+)',
    'P a b(+)',
    'P a b(+)',
    'A/A',
    'P a(T) b(+)',
    'A/A',
    1,
  ],
  ['reorder', 'b(+) a(T)', 'b(+) a', 'b(+) a', 'A/A', 'b(+) a(T)', 'A/A', 1],
  [
    'edits a.t',
    'a(T) b(+)',
    'a(X) b(+)',
    'a(X) b(+)',
    'AB/AB',
    'a(T) b(+)',
    'AB/AB',
    1,
  ],
  [
    'edits a.u',
    'a(T uX) b(+)',
    'a(uX) b(+)',
    'a(uX) b(+)',
    'A/A',
    'a(T uX) b(+)',
    'A/A',
    1,
  ],
  ['removes a', 'b(+)', 'b(+)', 'b(+)', 'A/A', 'a(T) b(+)', 'A/A', 1],
  [
    `append${EARLY}`,
    'a(T) b(+) P',
    'a b(+) P',
    'a b(+) P',
    'AB/AB',
    'a(T) b(+) P',
    'AB/AB',
    1,
  ],
  [
    `prepend${EARLY}`,
    'a(T) b(+) P',
    'a b(+) P',
    'a b(+) P',
    'AB/AB',
    'a(T) b(+) P',
    'AB/AB',
    1,
  ],
  [
    `insert first${EARLY}`,
    'a(T) b(+) P',
    'a b(+) P',
    'a b(+) P',
    'AB/AB',
    'a(T) b(+) P',
    'AB/AB',
    1,
  ],
  [
    `reorder${EARLY}`,
    'a(T) b(+)',
    'a b(+)',
    'a b(+)',
    'AB/AB',
    'a(T) b(+)',
    'AB/AB',
    1,
  ],
  [
    `edits a.t${EARLY}`,
    'a(T) b(+)',
    'a(X) b(+)',
    'a(X) b(+)',
    'AB/AB',
    'a(T) b(+)',
    'AB/AB',
    1,
  ],
  [
    `edits a.u${EARLY}`,
    'a(T uX) b(+)',
    'a(uX) b(+)',
    'a(uX) b(+)',
    'AB/AB',
    'a(T uX) b(+)',
    'AB/AB',
    1,
  ],
  [
    `removes a${EARLY}`,
    'b(+)',
    'b(+)',
    'b(+)',
    'AB/AB',
    'a(T) b(+)',
    'AB/AB',
    1,
  ],
  [
    `append${WHOLE}`,
    'a(T) b(+) P',
    'a b(+) P',
    'a b(+) P',
    'A/A',
    'a(T) b(+) P',
    'A/A',
    1,
  ],
  [
    `prepend${WHOLE}`,
    'a(T) P b(+)',
    'a P b(+)',
    'a P b(+)',
    'A/A',
    'a(T) P b(+)',
    'A/A',
    1,
  ],
  [
    `insert first${WHOLE}`,
    'P a(T) b(+)',
    'P a b(+)',
    'P a b(+)',
    'A/A',
    'P a(T) b(+)',
    'A/A',
    1,
  ],
  [
    `reorder${WHOLE}`,
    'b(+) a(T)',
    'b(+) a',
    'b(+) a',
    'A/A',
    'b(+) a(T)',
    'A/A',
    1,
  ],
  [
    `edits a.t${WHOLE}`,
    'a(T) b(+)',
    'a(X) b(+)',
    'a(X) b(+)',
    'AB/AB',
    'a(T) b(+)',
    'AB/AB',
    1,
  ],
  [
    `edits a.u${WHOLE}`,
    'a(T uX) b(+)',
    'a(uX) b(+)',
    'a(uX) b(+)',
    'A/A',
    'a(T uX) b(+)',
    'A/A',
    1,
  ],
  [`removes a${WHOLE}`, 'b(+)', 'b(+)', 'b(+)', 'A/A', 'a(T) b(+)', 'A/A', 1],
  [
    'append, plain write to a.t itself',
    'a(PL) b P',
    'a(PL) b P',
    'a(PL) b P',
    'A/A',
    'a(PL) b P',
    'A/A',
    0,
  ],
  [
    'edits a.t, plain write to a.t itself',
    'a(PL) b',
    'a(PL) b',
    'a(PL) b',
    'AB/AB',
    'a(PL) b',
    'AB/AB',
    0,
  ],
  [
    'append, plain write to a.u',
    'a(T uPL) b P',
    'a(uPL) b P',
    'a(uPL) b P',
    'A/A',
    'a(T uPL) b P',
    'A/A',
    1,
  ],
  [
    'append, plain write into a row T added',
    'a(T) b P Q(TQ +)',
    'a b P',
    'a b P',
    'B/B',
    'a(T) b P Q(TQ +)',
    'A/A',
    2,
  ],
];
/** What a build that drops an edit in a row that is gone gave: the rule set `gone: 'dropped'`. */
const DROPPED_ROW: readonly Accepted[] = [
  ['removes a', 'b(+)', 'b(+)', 'b(+)', 'A/A', 'b(+)', 'A/A', 0],
  [`removes a${EARLY}`, 'b(+)', 'b(+)', 'b(+)', 'AB/AB', 'b(+)', 'AB/AB', 0],
  [`removes a${WHOLE}`, 'b(+)', 'b(+)', 'b(+)', 'A/A', 'b(+)', 'A/A', 0],
];
/**
 * With no key the fold keeps one side whole where both changed the rows and a length differs, and
 * an edit in a row that is gone has no row to be put back in: it is dropped.
 */
const UNKEYED: readonly Accepted[] = [
  DROPPED_ROW[0],
  DROPPED_ROW[2],
  [
    `append${EARLY}`,
    'a(T) b(+)',
    'a b(+)',
    'a b(+)',
    'AB/AB',
    'a(T) b(+)',
    'AB/AB',
    1,
  ],
  [
    `prepend${EARLY}`,
    'a(T) b(+)',
    'a b(+)',
    'a b(+)',
    'AB/AB',
    'a(T) b(+)',
    'AB/AB',
    1,
  ],
  [
    `insert first${EARLY}`,
    'a(T) b(+)',
    'a b(+)',
    'a b(+)',
    'AB/AB',
    'a(T) b(+)',
    'AB/AB',
    1,
  ],
  [
    `removes a${EARLY}`,
    'a(T) b(+)',
    'a b(+)',
    'a b(+)',
    'AB/AB',
    'a(T) b(+)',
    'AB/AB',
    1,
  ],
];

const told = (doc: Rec): string =>
  (doc['rows'] as readonly Rec[])
    .map((r) => {
      const marks = [
        r['t'] === r['id'] ? '' : r['t'],
        r['u'] ? `u${r['u']}` : '',
        r['done'] ? '+' : '',
      ].filter(Boolean);
      return marks.length ? `${r['id']}(${marks.join(' ')})` : `${r['id']}`;
    })
    .join(' ');

const accepted = (
  name: string,
  keyed: boolean,
  how: 'end' | 'abort',
  rules: Rules = RULES,
) => {
  const P = { id: 'P', t: 'P', u: 0 };
  const x = (f: string) => (rows: readonly Rec[]) =>
    rows.map((r) => (r['id'] === 'a' ? { ...r, [f]: 'X' } : r));
  const peer: Record<string, (rows: readonly Rec[]) => readonly Val[]> = {
    append: (rows) => [...rows, P],
    prepend: ([a, b]) => [a, P, b],
    'insert first': (rows) => [P, ...rows],
    reorder: (rows) => [...rows].reverse(),
    'edits a.t': x('t'),
    'edits a.u': x('u'),
    'removes a': (rows) => rows.filter((r) => r['id'] !== 'a'),
  };
  const [does, how2 = ''] = name.split(', ');
  const plain: Write =
    {
      'plain write to a.t itself': cell('a', 't', 'PL'),
      'plain write to a.u': cell('a', 'u', 'PL'),
      'plain write into a row T added': cell('Q', 'done', 1),
      'tick by whole-array set': {
        w: 'cell-whole',
        id: 'b',
        f: 'done',
        v: 1,
      } as const,
    }[how2] ?? cell('b', 'done', 1);
  const early = name.endsWith(EARLY);
  const start = {
    rows: [
      { id: 'a', t: 'a', u: 0 },
      { id: 'b', t: 'b', u: 0 },
    ],
  };
  const s = new Scene(start, keyed, rules).a(cell('a', 't', 'T'), 1);
  if (how2.includes('T added'))
    s.a(
      all((rows) => [...rows, { id: 'Q', t: 'TQ', u: 0 }]),
      1,
    );
  s.pass('A', 'B').act(
    { t: 'write', at: 'B', w: all(peer[does]) },
    { t: 'tick', at: 'B' },
  );
  if (early) s.a(plain);
  s.pass('B', 'A');
  if (!early) s.a(plain);
  s.pass('A', 'B');
  const open = s.docs().map(told);
  const before = s.w.at('A').sent.length;
  s[how](1).deliver();
  const [mine, theirs] = s.docs().map(told);
  const live = (['A', 'B'] as const).map((o) =>
    s.w
      .at(o)
      .regs.live(['rows'])
      .map((l) => l.o)
      .join(''),
  );
  return {
    open,
    end: mine === theirs ? mine : `${mine} against ${theirs}`,
    live: live.join('/'),
    sent: s.w.at('A').sent.length - before,
    faults: s.faults(),
  };
};

describe('the acceptance case: an edit held, a peer changes the rows, a plain write beside it', () => {
  for (const keyed of [true, false])
    for (const [
      name,
      user,
      peer,
      aborted,
      live,
      saved,
      liveSaved,
      sent,
    ] of KEYED.map((r) =>
      keyed ? r : (UNKEYED.find((u) => u[0] === r[0]) ?? r),
    )) {
      const at = `${name}, ${keyed ? 'keyed' : 'no key'}`;
      it(`${at}, aborted`, () => {
        expect(accepted(name, keyed, 'abort')).toEqual({
          open: [user, peer],
          end: aborted,
          live,
          sent: 0,
          faults: [],
        });
      });
      it(`${at}, ended well`, () => {
        expect(accepted(name, keyed, 'end')).toEqual({
          open: [user, peer],
          end: saved,
          live: liveSaved,
          sent,
          faults: [],
        });
      });
    }

  for (const [name, user, peer, , , saved, live, sent] of DROPPED_ROW)
    it(`${name}, keyed, ended well, the edit in a row that is gone dropped`, () => {
      const rules: Rules = { ...RULES, gone: 'dropped' };
      expect(accepted(name, true, 'end', rules)).toEqual({
        open: [user, peer],
        end: saved,
        live,
        sent,
        faults: [NOT_LEFT],
      });
    });

  it('told by place, ten good ends with no key lose the saved edit and name it', () => {
    const rules: Rules = { ...RULES, rows: 'place' };
    const differ = KEYED.flatMap(([name, , , , , ,]) =>
      [true, false].flatMap((keyed) =>
        (['end', 'abort'] as const).flatMap((how) => {
          const [one, two] = [
            accepted(name, keyed, how),
            accepted(name, keyed, how, rules),
          ];
          return one.end === two.end ? [] : [`${keyed} ${how} ${name}`];
        }),
      ),
    );
    expect(differ).toHaveLength(10);
    expect(differ.every((d) => d.startsWith('false end'))).toBe(true);
  });
});

// ── directed histories ──────────────────────────────────────────────────────

describe('directed: identity', () => {
  const P = row(9, 'P');
  const ab = { rows: [row(1, 'a'), row(2, 'b')] };
  const rows = (...list: Rec[]): Rec => ({ rows: list });

  it('no key, a row put in before the edited one: the edit follows its row', () => {
    const s = () =>
      new Scene(ab).a(nth(1, 't', 'T!'), 1).b(all((r) => [P, ...r]));
    expect(s().docs()).toEqual([
      rows(P, row(1, 'a'), row(2, 'T!')),
      rows(P, row(1, 'a'), row(2, 'b')),
    ]);
    expect(s().abort(1).deliver().docs()).toEqual(
      both(rows(P, row(1, 'a'), row(2, 'b'))),
    );
    expect(s().end(1).deliver().docs()).toEqual(
      both(rows(P, row(1, 'a'), row(2, 'T!'))),
    );
  });

  it('a key that is there twice names nothing: the row is told as one with no key', () => {
    const twice = { rows: [row(1, 'a'), row(1, 'b')] };
    const s = new Scene(twice, true)
      .a(nth(1, 't', 'T!'), 1)
      .b(all((r) => [P, ...r]));
    expect(s.docs()[0]).toEqual(rows(P, row(1, 'a'), row(1, 'T!')));
    expect(s.end(1).deliver().docs()).toEqual(
      both(rows(P, row(1, 'a'), row(1, 'T!'))),
    );
  });

  it('the edited row is removed: the intent is detached; at a good end the switch decides', () => {
    const s = (gone: Rules['gone']) =>
      new Scene(ab, true, { ...RULES, gone })
        .a(cell(2, 't', 'T!'), 1)
        .b(all(([a]) => [a]));
    expect(s('dropped').docs()).toEqual(both(rows(row(1, 'a'))));
    expect(s('dropped').abort(1).deliver().docs()).toEqual(
      both(rows(row(1, 'a'))),
    );
    const dropped = s('dropped').end(1).deliver();
    expect(dropped.docs()).toEqual(both(rows(row(1, 'a'))));
    expect(dropped.lost()).toBe(1);
    expect(dropped.faults()).toEqual([NOT_LEFT]);
    const published = s('published').end(1).deliver();
    expect(published.docs()).toEqual(both(rows(row(1, 'a'), row(2, 'T!'))));
    expect(published.lost()).toBe(0);
    expect(published.faults()).toEqual([]);
  });

  it('two equal rows with no key: which of the two went cannot be told', () => {
    const twins = { rows: [{ t: 'a' }, { t: 'a' }] };
    const s = (i: number) =>
      new Scene(twins).a(nth(i, 't', 'T!'), 1).b(all(([, b]) => [b]));
    expect(s(1).docs()[0]).toEqual({ rows: [{ t: 'a' }] });
    expect(s(1).end(1).deliver().docs()).toEqual(both({ rows: [{ t: 'a' }] }));
    expect(s(1).end(1).deliver().lost()).toBe(1);
    expect(s(0).docs()[0]).toEqual({ rows: [{ t: 'T!' }] });
    expect(s(0).end(1).deliver().docs()).toEqual(both({ rows: [{ t: 'T!' }] }));
  });

  it('a key becomes double and single again: the intent stays with its row', () => {
    const s = new Scene(ab, true)
      .a(cell(1, 't', 'T!'), 1)
      .b(all((r) => [...r, row(1, 'z')]));
    expect(s.docs()[0]).toEqual(rows(row(1, 'T!'), row(2, 'b'), row(1, 'z')));
    s.b(all((r) => r.slice(0, 2)));
    expect(s.docs()[0]).toEqual(rows(row(1, 'T!'), row(2, 'b')));
    expect(s.end(1).deliver().docs()).toEqual(
      both(rows(row(1, 'T!'), row(2, 'b'))),
    );
  });

  it('the row goes and comes back while the transaction is open', () => {
    for (const keyed of [true, false]) {
      const s = new Scene(ab, keyed)
        .a(cell(2, 't', 'T!'), 1)
        .b(all(([a]) => [a]));
      expect(s.docs()[0]).toEqual(rows(row(1, 'a')));
      s.b(all((r) => [...r, row(2, 'b')]));
      expect(s.docs()[0]).toEqual(rows(row(1, 'a'), row(2, 'T!')));
      expect(s.end(1).deliver().docs()).toEqual(
        both(rows(row(1, 'a'), row(2, 'T!'))),
      );
    }
  });

  it('no key, another row in the place of the edited one that shares a field takes the edit; told by place it does not', () => {
    const start = {
      rows: [row(1, 'a', { done: 0 }), row(2, 'b', { done: 0 })],
    };
    const other = row(7, 'other', { done: 0 });
    const s = (as: Rules['rows']) =>
      new Scene(start, false, { ...RULES, rows: as })
        .a(nth(0, 't', 'T!'), 1)
        .b(all(([, b]) => [other, b]));
    expect(s('followed').docs()[0]).toEqual(
      rows(row(7, 'T!', { done: 0 }), row(2, 'b', { done: 0 })),
    );
    expect(s('place').docs()[0]).toEqual(rows(other, row(2, 'b', { done: 0 })));
    expect(s('place').end(1).deliver().lost()).toBe(1);
  });

  it("a transaction gives a row another key: a write in it rides, and a peer's edit shows in it", () => {
    const s = new Scene(ab, true)
      .a(nth(0, 'id', 5), 1)
      .b(all(([, b]) => [row(1, 'X'), b]));
    expect(s.docs()[0]).toEqual(rows(row(5, 'X'), row(2, 'b')));
    s.a(nth(0, 't', 'PL')).pass('A', 'B');
    expect(s.docs()).toEqual([
      rows(row(5, 'PL'), row(2, 'b')),
      rows(row(1, 'X'), row(2, 'b')),
    ]);
    // whoever gave the key had not seen the peer's edit: the fold keeps that row beside the other
    expect(s.end(1).deliver().docs()).toEqual(
      both(rows(row(5, 'PL'), row(2, 'b'), row(1, 'X'))),
    );
  });

  it('a key written on a row an intent of another one is in: one row, once both are saved', () => {
    const s = (renamer: Rules['renamer']) =>
      new Scene(ab, true, { ...RULES, renamer })
        .a(cell(1, 't', 'T2'), 2)
        .a(nth(0, 'id', 5), 1)
        .end(1)
        .deliver();
    const waits = s('needs');
    expect(waits.docs()).toEqual([rows(row(5, 'T2'), row(2, 'b')), ab]);
    expect(waits.w.at('A').behind()).toBe(true);
    expect(waits.end(2).deliver().docs()).toEqual(
      both(rows(row(5, 'T2'), row(2, 'b'))),
    );
    expect(s('alone').docs()[1]).toEqual(rows(row(5, 'a'), row(2, 'b')));
  });
  it('the same by a plain write: it rides; an abort drops it, and names it', () => {
    const s = () =>
      new Scene(ab, true).a(cell(1, 't', 'T'), 1).a(cell(1, 'id', 5));
    expect(s().docs()[0]).toEqual(rows(row(5, 'T'), row(2, 'b')));
    const saved = s();
    expect(saved.faults()).toEqual([]);
    expect(saved.docs()).toEqual(both(rows(row(5, 'T'), row(2, 'b'))));
    const gone = s();
    expect(gone.faults('abort')).toEqual([]);
    expect(gone.docs()).toEqual(both(ab));
    expect(gone.w.at('A').dropped.map((l) => l.at)).toEqual([
      ['rows/1', 'rows/5'],
    ]);
  });
  it('with a key there twice, by an intent or already, a row is told by its content', () => {
    const twice = new Scene(ab, true)
      .a(cell(1, 'id', 2), 1)
      .a(nth(1, 't', 'p'));
    expect(twice.docs()[0]).toEqual(rows(row(2, 'a'), row(2, 'p')));
    expect(twice.end(1).deliver().docs()).toEqual(
      both(rows(row(2, 'a'), row(2, 'p'))),
    );
    const third = new Scene(rows(row(1, 'a'), row(1, 'b')), true)
      .a(
        all((r) => [...r, row(1, 'c')]),
        1,
      )
      .end(1)
      .deliver();
    expect(third.docs()).toEqual(
      both(rows(row(1, 'a'), row(1, 'b'), row(1, 'c'))),
    );
  });
});

describe('directed: plain writes, carried values and ends', () => {
  const ab = { rows: [row(1, 'a'), row(2, 'b')] };

  it('a row put elsewhere by the app takes what is shown in it along: its own write', () => {
    const start = { ...ab, old: {} };
    const s = new Scene(start, true).a(cell(1, 't', 'T!'), 1).a({
      w: 'do',
      to: (d) => {
        const [first, ...others] = d['rows'] as readonly Rec[];
        return { rows: others, old: { k1: first } };
      },
    });
    expect(s.sent()).toEqual([
      [
        ['set', 'rows', ab.rows, [row(2, 'b')], 0, ''],
        ['set', 'old.k1', '-', row(1, 'T!'), 0, ''],
      ],
    ]);
    const end = both({ rows: [row(2, 'b')], old: { k1: row(1, 'T!') } });
    expect(s.abort(1).deliver().docs()).toEqual(end);
  });

  it('one whole set that edits a row and takes another out: clean, with a key and with none', () => {
    const s = (keyed: boolean, over: Partial<Rules> = {}) =>
      new Scene(ab, keyed, { ...RULES, ...over })
        .a(cell(1, 't', 'T!'), 1)
        .a(all(([a]) => [{ ...a, done: 1 }]));
    for (const keyed of [true, false]) {
      expect(s(keyed).sent()).toEqual([
        [['set', 'rows', ab.rows, [row(1, 'a', { done: 1 })], 0, '']],
      ]);
      expect(s(keyed).faults('abort')).toEqual([]);
    }
    expect(s(false, { gap: 'place' }).faults('abort')).toContain(
      'P1 an unsaved value is sent',
    );
  });
  it('with no key a row that keeps no field in such a set is a new one, and leaks', () => {
    const s = new Scene(
      { rows: [{ s: { k: 0, l: 0 } }, { s: { k: 5, l: 5 } }] },
      false,
    )
      .a(
        all(([a, b]) => [{ s: { ...(a['s'] as Rec), k: 'T!' } }, b]),
        1,
      )
      .a(all(([a]) => [{ s: { ...(a['s'] as Rec), l: 9 } }]));
    expect(s.faults('abort')).toContain('P1 an unsaved value is sent');
  });

  it('a plain write that replaces a record a transaction added rides, and is dropped with it', () => {
    const s = () =>
      new Scene({})
        .a(set('r', { k: 'T!' }), 1)
        .a(set('r', { k: 'plain' }))
        .pass('A', 'B');
    expect(s().docs()).toEqual([{ r: { k: 'plain' } }, {}]);
    expect(s().abort(1).deliver().docs()).toEqual(both({}));
    expect(s().end(1).deliver().docs()).toEqual(both({ r: { k: 'plain' } }));
    expect(s().end(1).deliver().sent()).toHaveLength(2);
  });

  it('a transaction edits a row another one added, and is saved first: the switch decides', () => {
    const s = (inside: Rules['inside']) =>
      new Scene({ rows: [row(1, 'a')] }, true, { ...RULES, inside })
        .a(
          all((r) => [...r, row(2, 'T1!')]),
          1,
        )
        .a(cell(2, 't', 'T2!'), 2)
        .end(2)
        .pass('A', 'B');
    const lost = s('lost');
    expect([lost.lost(), lost.sent()]).toEqual([1, []]);
    expect(lost.end(1).deliver().docs()).toEqual(
      both({ rows: [row(1, 'a'), row(2, 'T1!')] }),
    );
    expect(lost.faults()).toEqual([SHOWN_LOST, NOT_KEPT]);
    const owed = s('owed');
    expect([owed.lost(), owed.sent(), owed.w.at('A').behind()]).toEqual([
      0,
      [],
      true,
    ]);
    expect(owed.docs()[0]).toEqual({ rows: [row(1, 'a'), row(2, 'T2!')] });
    expect(owed.end(1).deliver().docs()).toEqual(
      both({ rows: [row(1, 'a'), row(2, 'T2!')] }),
    );
    const aborted = s('owed').abort(1).deliver();
    expect(aborted.docs()).toEqual(both({ rows: [row(1, 'a')] }));
    expect([aborted.lost(), aborted.w.at('A').behind()]).toEqual([1, false]);
  });

  it('a peer row that came between two edits of one transaction stays live beside its write', () => {
    const s = new Scene(ab, true)
      .a(cell(1, 't', 'T!'), 1)
      .b(all((r) => [...r, row(9, 'P')]))
      .a(cell(2, 't', 'T!!'), 1)
      .end(1)
      .deliver();
    expect(s.docs()).toEqual(
      both({ rows: [row(1, 'T!'), row(2, 'T!!'), row(9, 'P')] }),
    );
    expect(s.live('rows')).toBe('AB');
  });

  it('the record the edit is in is deleted: a good end drops the intent and names it', () => {
    const s = new Scene({ order: { note: '', sum: 10 } })
      .a(set('order.note', 'T!'), 1)
      .b({ w: 'delete', p: 'order' });
    expect(s.docs()).toEqual(both({}));
    expect(s.end(1).deliver().docs()).toEqual(both({}));
    expect(s.lost()).toBe(1);
  });

  it('a plain push while a transaction holds the last row removed', () => {
    const s = new Scene(ab, true)
      .a(
        all(([a]) => [a]),
        1,
      )
      .a(all((r) => [...r, row(3, 'n')]))
      .pass('A', 'B');
    expect(s.docs()).toEqual([
      { rows: [row(1, 'a'), row(3, 'n')] },
      { rows: [row(1, 'a'), row(2, 'b'), row(3, 'n')] },
    ]);
    expect(s.abort(1).deliver().docs()).toEqual(
      both({ rows: [row(1, 'a'), row(2, 'b'), row(3, 'n')] }),
    );
  });

  it('a plain write of the order a transaction already shows changes nothing', () => {
    const s = new Scene(ab, true)
      .a(
        all((r) => [...r].reverse()),
        1,
      )
      .a(all((r) => [...r]))
      .abort(1)
      .deliver();
    expect([s.docs(), s.sent()]).toEqual([both(ab), []]);
  });

  it('a leaf written with the value a transaction shows is a write, beside a hidden one', () => {
    const s = new Scene({ status: 'draft' })
      .a(set('status', 'mine'), 1)
      .b(set('status', 'approved'))
      .a(set('status', 'mine'))
      .pass('A', 'B');
    expect(s.docs()).toEqual(both({ status: 'mine' }));
    expect(s.live('status')).toBe('AB');
    expect(s.sent()).toEqual([[['set', 'status', 'approved', 'mine', 0, '']]]);
    expect(s.abort(1).deliver().docs()).toEqual(both({ status: 'mine' }));
  });
});

describe('directed: scopes, hydrate, destroy, two transactions', () => {
  const x = (v: Val) => set('x', v);

  it('a bump inside a transaction is a condition of its intent', () => {
    const s = new Scene({ x: 0 }).act({
      t: 'write',
      at: 'A',
      txn: 1,
      bump: true,
      w: x(1),
    });
    expect(s.pass('A', 'B').sent()).toEqual([]);
    expect(s.end(1).deliver().sent()).toEqual([[['set', 'x', 0, 1, 1, '']]]);
    expect(s.docs()).toEqual(both({ x: 1 }));
  });

  it('a bump its author saw is matched, a later write of that peer stays live beside', () => {
    const s = new Scene({ x: 0 })
      .act({ t: 'write', at: 'B', bump: true, w: x(5) })
      .pass('B', 'A')
      .a(x(6), 1)
      .b(x(7))
      .end(1)
      .deliver();
    expect(s.sent()).toEqual([[['set', 'x', 7, 6, 1, '']]]);
    expect([s.docs(), s.live('x')]).toEqual([both({ x: 6 }), 'AB']);
  });

  it('a scope with an older frontier inside a transaction, aborted, then again and saved', () => {
    const scoped = (txn: number, v: Val): Act => ({
      t: 'write',
      at: 'A',
      txn,
      scoped: true,
      w: x(v),
    });
    const s = new Scene({ x: 0 })
      .act({ t: 'mark', at: 'A' })
      .b(x(5))
      .act(scoped(1, 6))
      .pass('A', 'B');
    expect([s.docs(), s.sent()]).toEqual([[{ x: 6 }, { x: 5 }], []]);
    expect(s.abort(1).docs()).toEqual(both({ x: 5 }));
    s.act(scoped(2, 8)).end(2).deliver();
    expect(s.sent()).toEqual([[['set', 'x', 5, 8, 0, '']]]);
    expect([s.docs(), s.live('x')]).toEqual([both({ x: 8 }), 'AB']);
  });

  it('a hydrate while a transaction is open keeps its intent and its conditions', () => {
    const s = new Scene({ x: 0, y: 0 })
      .b(x(5))
      .a(x(6), 1)
      .act(
        { t: 'write', at: 'B', w: set('y', 9) },
        { t: 'hydrate', at: 'A', from: 'B' },
      );
    expect(s.docs()).toEqual([
      { x: 6, y: 9 },
      { x: 5, y: 9 },
    ]);
    s.end(1).deliver();
    expect(s.sent()).toEqual([[['set', 'x', 5, 6, 0, 'B']]]);
    expect([s.docs(), s.live('x')]).toEqual([both({ x: 6, y: 9 }), 'A']);
  });

  it('a snapshot is of the base; behind from a good end on; a destroy publishes what is owed', () => {
    const s = new Scene({ x: 0 }).a(x(6), 1).a(x(7), 2);
    const a = s.w.at('A');
    expect([a.settled(), a.behind()]).toEqual([{ x: 0 }, false]);
    s.end(1);
    expect([a.behind(), s.sent()]).toEqual([true, []]);
    s.act({ t: 'destroy', at: 'A' });
    expect(s.sent()).toEqual([[['set', 'x', 0, 6, 0, '']]]);
    expect([a.behind(), a.shown()]).toEqual([false, { x: 6 }]);
  });

  it('the root written whole, by the transaction and by a plain write', () => {
    const root = (to: (d: Rec) => Rec): Write => ({ w: 'do', to });
    const s = new Scene({ x: 0, y: 0 })
      .a(
        root(() => ({ x: 6, y: 0 })),
        1,
      )
      .a(root((d) => ({ ...d, y: 1 })))
      .pass('A', 'B');
    expect(s.docs()).toEqual([
      { x: 6, y: 1 },
      { x: 0, y: 1 },
    ]);
    expect(s.abort(1).deliver().docs()).toEqual(both({ x: 0, y: 1 }));
  });

  it('two transactions on one target, each way and each order of ending: the one typed last', () => {
    const s = () => new Scene({ x: 0 }).a(x('first'), 1).a(x('second'), 2);
    expect(s().abort(1).end(2).deliver().docs()).toEqual(both({ x: 'second' }));
    expect(s().end(1).abort(2).deliver().docs()).toEqual(both({ x: 'first' }));
    expect(s().end(1).deliver().docs()).toEqual([
      { x: 'second' },
      { x: 'first' },
    ]);
    expect(s().end(1).deliver().end(2).deliver().docs()).toEqual(
      both({ x: 'second' }),
    );
    expect(s().end(2).deliver().docs()).toEqual(both({ x: 'second' }));
    const last = s().end(2).deliver().end(1).deliver();
    expect(last.docs()).toEqual(both({ x: 'second' }));
    expect(last.sent()).toHaveLength(1);
  });

  it('a saved change inside an older open intent: that one takes it in, or writes over it', () => {
    const s = (inner: Rules['inner']) =>
      new Scene({ a: { b: 'b0' } }, false, { ...RULES, inner })
        .a({ w: 'delete', p: 'a' }, 1)
        .a(set('a', { b: 'v1' }), 1)
        .a(set('a.b', 'v2'), 2)
        .end(2)
        .deliver();
    const taken = s('taken-in');
    expect(taken.docs()).toEqual(both({ a: { b: 'v2' } }));
    expect(taken.faults()).toEqual([]);
    expect(taken.docs()).toEqual(both({ a: { b: 'v2' } }));
    // sent as saved, and hidden at once under the older intent
    const left = s('left');
    expect(left.docs()).toEqual([{ a: { b: 'v1' } }, { a: { b: 'v2' } }]);
    expect(left.faults()).toEqual([
      MOVES,
      'P6 a saved value is lost to an older write of its author',
    ]);
    expect(left.docs()).toEqual(both({ a: { b: 'v1' } }));
  });

  it('a plain write that rode inside an older open intent is taken in when it is published', () => {
    const s = (inner: Rules['inner']) =>
      new Scene({ a: { b: 'b0' } }, false, { ...RULES, inner })
        .a({ w: 'delete', p: 'a' }, 1)
        .a(set('a', { b: 'v1' }), 1)
        .a(set('a.n', { k: 'v2' }), 2)
        .a(set('a.n.k', 'plain'))
        .end(2)
        .deliver();
    const taken = s('taken-in');
    expect(taken.faults()).toEqual([]);
    expect(taken.docs()).toEqual(both({ a: { b: 'v1', n: { k: 'plain' } } }));
    const left = s('saved-only');
    expect(left.faults()).toEqual([
      MOVES,
      'P2 a published value is lost to an older write of its author',
    ]);
    expect(left.docs()).toEqual(both({ a: { b: 'v1', n: { k: 'v2' } } }));
  });

  it('a peer writes the value an intent holds, then another one', () => {
    const s = new Scene({ x: 0 }).a(x(6), 1).b(x(6)).b(x(7));
    expect(s.docs()).toEqual([{ x: 6 }, { x: 7 }]);
    expect(s.end(1).deliver().docs()).toEqual(both({ x: 6 }));
  });
});

describe('directed: a row put in or taken out under a key is at that key', () => {
  const ab = { rows: [row(1, 'a', { u: 'u' }), row(2, 'b')] };
  const cut: Write = { w: 'cut', id: 1 };
  const push = (v: string): Write => ({ w: 'push', id: 1, v });
  const scene = (keyed: Rules['keyed']) =>
    new Scene(ab, true, { ...RULES, keyed });

  it('two transactions put the row in: the one typed last, though it is saved first', () => {
    const s = (keyed: Rules['keyed']) =>
      scene(keyed).a(cut, 1).a(push('v1'), 2).a(cut, 1).a(push('v3'), 1);
    const at = s('target');
    expect(at.faults()).toEqual([]);
    expect(at.docs()).toEqual(both({ rows: [row(2, 'b'), row(1, 'v3')] }));
    const shown = s('shown');
    expect(shown.faults()).toEqual([
      MOVES,
      'P6 a saved value is lost to an older write of its author',
    ]);
    expect(shown.docs()).toEqual(both({ rows: [row(2, 'b'), row(1, 'v1')] }));
  });

  it('put back by a plain write, or by a transaction saved first: the older removal is over', () => {
    for (const txn of [undefined, 2]) {
      const s = (keyed: Rules['keyed']) => {
        const one = scene(keyed).a(cut, 1).a(push('v'), txn);
        return (txn ? one.end(txn) : one).deliver();
      };
      const at = s('target');
      expect(at.faults()).toEqual([]);
      expect(at.docs()).toEqual(both({ rows: [row(1, 'v'), row(2, 'b')] }));
      const shown = s('shown');
      expect(shown.faults()).toEqual([
        txn ? MOVES : NOT_WRITTEN,
        `${txn ? 'P6 a saved' : 'P2 a published'} value is lost to an older write of its author`,
      ]);
      expect(shown.docs()).toEqual(both({ rows: [row(2, 'b')] }));
    }
  });

  it('a later saved removal ends an older put-in and an older edit of the row, and names neither', () => {
    const s = new Scene({ rows: [] }, true)
      .a(push('v'), 2)
      .a(cut, 1)
      .end(1)
      .deliver();
    expect(s.faults()).toEqual([]);
    expect([s.docs(), s.lost()]).toEqual([both({ rows: [] }), 0]);
    const edited = scene('target')
      .a(cell(1, 't', 'v'), 2)
      .a(cut, 1)
      .end(1);
    expect(edited.faults()).toEqual([]);
    expect([edited.docs(), edited.lost()]).toEqual([
      both({ rows: [row(2, 'b')] }),
      0,
    ]);
  });

  it('a saved edit in a row a plain write then took out is superseded: gone, and not named', () => {
    const s = scene('target')
      .a({ w: 'push', id: 9, v: 'v' }, 2)
      .a({ w: 'edit-and-cut', id: 9, v: 'edit', cut: 1 }, 1)
      .a({ w: 'cut', id: 9 })
      .abort(2)
      .end(1)
      .deliver();
    expect(s.faults()).toEqual([]);
    expect([s.docs(), s.lost()]).toEqual([both({ rows: [row(2, 'b')] }), 0]);
  });
});

describe('directed: an intent the author of a later write did not see waits', () => {
  it('a plain write makes anew the record a detached intent is in: both are in it', () => {
    const start = { rows: [row(1, 'a'), row(2, 'b'), row(3, 'c')] };
    const s = (unseen: Rules['unseen']) =>
      new Scene(start, true, { ...RULES, unseen })
        .a({ w: 'archive', id: 2 }, 2)
        .a({ w: 'archive', id: 3 }, 1)
        .abort(2)
        .a({ w: 'archive', id: 1 })
        .end(1)
        .deliver();
    const waits = s('waits');
    expect(waits.faults()).toEqual([]);
    expect([waits.docs(), waits.lost()]).toEqual([
      both({ rows: [row(2, 'b')], old: { 1: row(1, 'a'), 3: row(3, 'c') } }),
      0,
    ]);
    const ended = s('ended');
    expect(ended.docs()).toEqual(
      both({ rows: [row(2, 'b')], old: { 1: row(1, 'a') } }),
    );
    expect(ended.faults()).toContain(
      'P6 a saved write is neither sent nor named',
    );
  });

  it('the price: an older value comes back over the one typed after it, at once and once saved', () => {
    const s = new Scene({ a: { b: 'b0' } })
      .a(set('a.b', 'older'), 1)
      .b({ w: 'delete', p: 'a' })
      .a(set('a', { b: 'typed after' }))
      .pass('A', 'B');
    expect(s.docs()).toEqual([
      { a: { b: 'older' } },
      { a: { b: 'typed after' } },
    ]);
    expect(s.faults()).toEqual([]);
    expect(s.docs()).toEqual(both({ a: { b: 'older' } }));
    expect(s.w.named.has(WAITED)).toBe(true);
  });
});

describe('directed: a plain write that is dropped with a transaction is named', () => {
  const rides = (undone: Rules['undone'] = 'named') =>
    new Scene({ x: 0 }, false, { ...RULES, undone })
      .a(set('r', { k: 'T!' }), 1)
      .a(set('r.k', 'plain'));

  it('at an abort, and nothing is sent; not at a good end', () => {
    const s = rides().abort(1);
    expect(s.w.at('A').dropped).toEqual([
      { made: 1, txn: null, why: 'dropped', at: ['r/k'] },
    ]);
    expect([s.sent(), s.faults()]).toEqual([[], []]);
    expect(s.w.named.get(DROPPED)).toBe(1);
    expect(s.docs()).toEqual(both({ x: 0 }));
    const good = rides().end(1).deliver();
    expect(good.w.at('A').dropped).toEqual([]);
    expect(good.docs()).toEqual(both({ x: 0, r: { k: 'plain' } }));
    expect(rides('unsaid').abort(1).faults()).toEqual([UNSAID]);
  });

  it('once, whatever its parts and however many transactions it waited for', () => {
    const [a, b] = [row(1, 'a'), row(2, 'b')];
    const s = new Scene({ rows: [a, b] }, true)
      .a({ w: 'archive', id: 2 }, 1)
      .a({ w: 'push', id: 9, v: 'v' }, 2)
      .a({ w: 'archive', id: 9 })
      .abort(1, 2);
    expect(s.w.at('A').dropped).toEqual([
      { made: 2, txn: null, why: 'dropped', at: ['rows/9', 'old/9'] },
    ]);
    expect(s.faults()).toEqual([]);
    expect(s.docs()).toEqual(both({ rows: [a, b] }));
  });

  it('a destroy drops it too, and names it', () => {
    const s = rides().act({ t: 'destroy', at: 'A' });
    expect(s.w.at('A').dropped).toEqual([
      { made: 1, txn: null, why: 'dropped', at: ['r/k'] },
    ]);
    expect(s.sent()).toEqual([]);
  });

  it('written over by the transaction it waited for, which then aborts: superseded, and not named', () => {
    const s = rides().a(set('r.k', 'T!!'), 1).abort(1);
    expect([s.w.at('A').dropped, s.faults()]).toEqual([[], []]);
    expect(s.w.named.has(COVERED)).toBe(true);
    expect(s.docs()).toEqual(both({ x: 0 }));
  });
});

describe('directed: inside one transaction a later write ends the older one, detached or not', () => {
  const NEITHER = 'P6 a saved write is neither sent nor named';
  const of = (start: Rec, keyed: boolean, within: Rules['within']) =>
    new Scene(start, keyed, { ...RULES, within });

  it('its older value is gone and not named, and the one typed after it is sent; or never is', () => {
    const s = (within: Rules['within']) =>
      of({ a: { b: 'b0' } }, false, within)
        .a(set('a.b', 'older'), 1)
        .b({ w: 'delete', p: 'a' })
        .a(set('a', { b: 'typed after' }), 1);
    const ended = s('ended');
    expect(ended.docs()).toEqual([{ a: { b: 'typed after' } }, {}]);
    expect([ended.faults(), ended.lost()]).toEqual([[], 0]);
    expect(ended.w.named.has(WAITED)).toBe(false);
    expect(ended.docs()).toEqual(both({ a: { b: 'typed after' } }));
    const waits = s('waits');
    expect(waits.docs()[0]).toEqual({ a: { b: 'older' } });
    expect([waits.faults(), waits.lost()]).toEqual([[NEITHER], 0]);
    expect(waits.docs()).toEqual(both({ a: { b: 'older' } }));
  });

  it('the same in a row put in again under its key', () => {
    const start = { rows: [row(1, 'a'), row(2, 'b')] };
    const s = (within: Rules['within']) =>
      of(start, true, within)
        .a(cell(1, 't', 'older'), 1)
        .b({ w: 'cut', id: 1 })
        .a({ w: 'push', id: 1, v: 'typed after' }, 1);
    const end = (t: string) => ({ rows: [row(2, 'b'), row(1, t)] });
    const [ended, waits] = [s('ended'), s('waits')];
    expect([ended.faults(), ended.lost()]).toEqual([[], 0]);
    expect(ended.docs()).toEqual(both(end('typed after')));
    expect(waits.faults()).toEqual([NEITHER]);
    expect(waits.docs()).toEqual(both(end('older')));
  });

  it('a record made anew as the transaction shows it, without what is detached in it: that is gone', () => {
    const start = { rows: [row(1, 'a'), row(2, 'b'), row(3, 'c')] };
    const s = (within: Rules['within']) =>
      of(start, true, within)
        .a({ w: 'archive', id: 2 }, 2)
        .a({ w: 'archive', id: 3 }, 1)
        .abort(2)
        .a({ w: 'archive', id: 1 }, 1);
    const old = { rows: [row(2, 'b')], old: { 1: row(1, 'a') } };
    const ended = s('ended');
    expect(ended.docs()[0]).toEqual(old);
    expect([ended.faults(), ended.lost()]).toEqual([[], 0]);
    expect(ended.docs()).toEqual(both(old));
    const whole = { ...old, old: { ...old.old, 3: row(3, 'c') } };
    const waits = s('waits');
    expect([waits.faults(), waits.docs()]).toEqual([[], both(whole)]);
  });

  it('across transactions, and beside a plain write, the older one waits as before', () => {
    for (const [older, later] of [
      [1, 2],
      [1, undefined],
    ] as const) {
      const s = new Scene({ a: { b: 'b0' } })
        .a(set('a.b', 'older'), older)
        .b({ w: 'delete', p: 'a' })
        .a(set('a', { b: 'typed after' }), later);
      if (later) s.end(later);
      s.deliver();
      expect(s.docs()).toEqual([
        { a: { b: 'older' } },
        { a: { b: 'typed after' } },
      ]);
      expect(s.end(1).deliver().faults()).toEqual([]);
      expect(s.w.named.has(WAITED)).toBe(true);
      expect(s.docs()).toEqual(both({ a: { b: 'older' } }));
    }
  });
});

describe('directed: a plain leaf written where a record was takes out what was in it', () => {
  const start = { a: { b: 'b0', c: 'c0' } };
  const inside = () => new Scene(start).a(set('a.b', 'T!'), 1);

  it('an intent in the record is superseded, by a plain write and by a saved one', () => {
    const plain = inside().a(set('a', 5)).pass('A', 'B');
    expect(plain.docs()).toEqual(both({ a: 5 }));
    const saved = inside().a(set('a', 5), 2).end(2).deliver();
    expect(saved.docs()).toEqual(both({ a: 5 }));
    for (const s of [plain, saved]) {
      expect(s.faults()).toEqual([]);
      expect([s.docs(), s.lost()]).toEqual([both({ a: 5 }), 0]);
      expect(s.sent()).toHaveLength(1);
    }
  });

  it("by a peer's write it is detached: it waits, and is lost and named at its good end", () => {
    const s = inside().b(set('a', 5));
    expect(s.docs()).toEqual(both({ a: 5 }));
    expect(s.faults()).toEqual([]);
    expect([s.docs(), s.lost()]).toEqual([both({ a: 5 }), 1]);
  });

  it('a leaf an open transaction holds is ended by a later write below it, and is named', () => {
    for (const txn of [undefined, 3]) {
      const s = (leaf: Rules['leaf']) => {
        const one = new Scene(start, false, { ...RULES, leaf })
          .a(set('a', 5), 2)
          .a(set('a', { b: 'v1' }), 1)
          .a(set('a.b', 'v2'), txn)
          .abort(1);
        return txn ? one.end(txn) : one;
      };
      const removal = s('removal');
      expect(removal.faults()).toEqual([]);
      expect(removal.docs()).toEqual(both({ a: { b: 'v2', c: 'c0' } }));
      expect(removal.w.at('A').unmade).toEqual([
        { made: 0, txn: 2, why: 'undone', at: ['a'] },
      ]);
      const value = s('value');
      expect(value.faults()).toEqual([
        `${txn ? 'P6 a saved' : 'P2 a published'} value is lost to an older write of its author`,
      ]);
      expect(value.docs()).toEqual(both({ a: 5 }));
    }
  });

  it('the same where the record it is over came from a peer after it', () => {
    const s = new Scene({ x: 0 })
      .a(set('z', 5), 2)
      .b(set('z', { k: 0 }))
      .a(set('z', { k: 1 }), 1)
      .a(set('z.k', 2))
      .abort(1);
    expect(s.faults()).toEqual([]);
    expect(s.docs()).toEqual(both({ x: 0, z: { k: 2 } }));
    expect(s.w.at('A').unmade).toHaveLength(1);
  });

  it('a plain write in a record only a transaction has, over a leaf, rides', () => {
    const s = () =>
      new Scene({ a: 4 }).a(set('a', { b: 'T!' }), 1).a(set('a.n', 'plain'));
    const bad = s().abort(1);
    expect([bad.faults(), bad.docs()]).toEqual([[], both({ a: 4 })]);
    expect([bad.w.at('A').dropped.length, bad.lost()]).toEqual([1, 0]);
    const good = s().end(1).deliver();
    expect(good.docs()).toEqual(both({ a: { b: 'T!', n: 'plain' } }));
  });
});

// ── the switches `removal` and `parts` ──────────────────────────────────────

describe('a write below what an older open transaction took out: the switch decides', () => {
  const start = { a: { b: 'b0', c: 'c0' } };
  const gone: Write = { w: 'delete', p: 'a' };
  const s = (removal: Rules['removal'], txn?: number) => {
    const one = new Scene(start, false, { ...RULES, removal })
      .a(gone, 2)
      .a(set('a', { b: 'v1' }), 1)
      .a(set('a.b', 'v2'), txn)
      .abort(1);
    return (txn ? one.end(txn) : one).deliver();
  };

  it('a plain write and a saved one: gone with the record, or the record stays', () => {
    for (const txn of [undefined, 3]) {
      const stands = s('stands', txn);
      expect(stands.docs()[1]).toEqual({ a: { b: 'v2', c: 'c0' } });
      expect(stands.faults()).toEqual([
        `${txn ? 'P6 a saved' : 'P2 a published'} value is lost to an older write of its author`,
      ]);
      expect(stands.docs()).toEqual(both({}));
      const ended = s('ended', txn);
      expect(ended.faults()).toEqual([]);
      expect(ended.docs()).toEqual(both({ a: { b: 'v2', c: 'c0' } }));
      expect(ended.w.at('A').unmade).toHaveLength(1);
    }
  });

  it('the removal is named when its transaction ends well, and not when it aborts', () => {
    const one = s('ended');
    expect(one.w.at('A').unmade).toEqual([]);
    expect(one.abort(2).w.at('A').unmade).toEqual([]);
    expect(s('ended').end(2).w.at('A').unmade).toHaveLength(1);
  });

  it('a removed row put back by another transaction, and edited', () => {
    const rows = { rows: [row(1, 'a', { u: 'u' }), row(2, 'b')] };
    const r = (removal: Rules['removal']) =>
      new Scene(rows, true, { ...RULES, removal })
        .a({ w: 'cut', id: 1 }, 2)
        .a({ w: 'push', id: 1, v: 'v1' }, 1)
        .a(cell(1, 't', 'v2'))
        .abort(1);
    const [stands, ended] = [r('stands'), r('ended')];
    expect(stands.faults()).toEqual([
      'P2 a published value is lost to an older write of its author',
    ]);
    expect(ended.faults()).toEqual([]);
    expect(stands.docs()).toEqual(both({ rows: [row(2, 'b')] }));
    expect(ended.docs()).toEqual(
      both({ rows: [row(1, 'v2', { u: 'u' }), row(2, 'b')] }),
    );
  });

  it('the other intents of the transaction stay: a row put elsewhere is in both places', () => {
    const rows = { rows: [row(1, 'a'), row(2, 'b')] };
    const r = new Scene(rows, true, RULES)
      .a({ w: 'archive', id: 1 }, 2)
      .a({ w: 'push', id: 1, v: 'v1' }, 1)
      .a(cell(1, 't', 'v2'))
      .abort(1);
    expect(r.faults()).toEqual([]);
    expect(r.docs()).toEqual(
      both({ rows: [row(1, 'v2'), row(2, 'b')], old: { 1: row(1, 'a') } }),
    );
  });

  it('the fields of the record that was taken out come back with it', () => {
    const r = new Scene(start, false, RULES)
      .a(gone, 2)
      .a(set('a', { b: 'v1' }), 1)
      .a(set('a', { b: 'v2' }))
      .abort(1);
    expect(r.faults()).toEqual([]);
    expect(r.docs()).toEqual(both({ a: { b: 'v2', c: 'c0' } }));
    expect(asIfNever(r.w)).toBe(FIELDS);
  });
});

describe('a plain write with two targets, one in what a transaction added: the switch decides', () => {
  const [a, b, c] = [row(1, 'a'), row(2, 'b'), row(3, 'c')];
  const archive = (id: number): Write => ({ w: 'archive', id });
  const scene = (parts: Rules['parts']) =>
    new Scene({ rows: [a, b, c] }, true, { ...RULES, parts });
  const s = (parts: Rules['parts']) =>
    scene(parts).a(archive(2), 1).a(archive(1)).pass('A', 'B');

  it('it is shown as it was made, and a peer has a part of it, nothing of it, or all of it', () => {
    const shown = { rows: [c], old: { 1: a, 2: b } };
    expect(s('split').docs()).toEqual([shown, { rows: [b, c] }]);
    expect(s('whole-rides').docs()).toEqual([shown, { rows: [a, b, c] }]);
    expect(s('whole-now').docs()).toEqual([
      shown,
      { rows: [b, c], old: { 1: a } },
    ]);
  });

  it('after an abort: the row is in neither list, in the first one, or in the second', () => {
    const [split, rides, now] = (
      ['split', 'whole-rides', 'whole-now'] as const
    ).map((parts) => s(parts).abort(1));
    expect(split.faults()).toEqual(['P3 a plain write is sent in part']);
    expect(split.docs()).toEqual(both({ rows: [b, c] }));
    expect(rides.faults()).toEqual([]);
    expect(rides.docs()).toEqual(both({ rows: [a, b, c] }));
    expect(rides.w.named.has(DROPPED)).toBe(true);
    expect(now.faults()).toEqual([CONTAINER]);
    expect(now.docs()).toEqual(both({ rows: [b, c], old: { 1: a } }));
  });

  it('after a good end all three show the same; the intent adds to the container made before it', () => {
    for (const parts of ['split', 'whole-rides', 'whole-now'] as const) {
      const one = s(parts).end(1).deliver();
      expect(one.docs()).toEqual(both({ rows: [c], old: { 1: a, 2: b } }));
    }
    expect(s('whole-now').end(1).deliver().sent()[1]).toEqual([
      ['set', 'rows', [b, c], [c], 0, 'A'],
      ['set', 'old.2', '-', b, 0, ''],
    ]);
  });

  it('whole now, beside a peer that makes the same container: the fold keeps one of the two', () => {
    const one = scene('whole-now')
      .a(archive(2), 1)
      .act({ t: 'write', at: 'B', w: archive(2) })
      .act({ t: 'write', at: 'B', w: cell(1, 't', 'B') })
      .a(archive(1));
    expect(one.faults('abort')).toEqual([
      CONTAINER,
      'P2 a published value is lost, nobody wrote there',
    ]);
  });

  it('whole now, a list only a transaction has: made with the one row', () => {
    const one = new Scene({ x: 0 }, true, { ...RULES, parts: 'whole-now' })
      .a(set('rows', [a]), 1)
      .a({
        w: 'do',
        to: (d) => ({ x: 1, rows: [...(d['rows'] as readonly Val[]), b] }),
      })
      .pass('A', 'B');
    expect(one.docs()).toEqual([
      { x: 1, rows: [a, b] },
      { x: 1, rows: [b] },
    ]);
    expect(one.end(1).deliver().docs()).toEqual(both({ x: 1, rows: [a, b] }));
  });

  it('whole now, in a row only a transaction has: no container to make, so it rides whole', () => {
    const one = scene('whole-now')
      .a({ w: 'push', id: 9, v: 'v' }, 1)
      .a({ w: 'edit-and-cut', id: 9, v: 'plain', cut: 1 })
      .pass('A', 'B');
    const nine = row(9, 'v', { u: 'plain' });
    expect(one.docs()).toEqual([{ rows: [b, c, nine] }, { rows: [a, b, c] }]);
    expect(one.faults('abort')).toEqual([]);
    expect(one.docs()).toEqual(both({ rows: [a, b, c] }));
  });

  it('whole rides, with two transactions: after the last good end, or dropped if one aborts', () => {
    const two = () =>
      scene('whole-rides')
        .a(archive(2), 1)
        .a({ w: 'push', id: 9, v: 'v' }, 2)
        .a(archive(9));
    const nine = row(9, 'v');
    const good = two().end(2).deliver();
    expect(good.docs()[1]).toEqual({ rows: [a, b, c, nine] });
    expect(good.end(1).deliver().docs()).toEqual(
      both({ rows: [a, c], old: { 2: b, 9: nine } }),
    );
    expect(good.faults()).toEqual([]);
    const bad = two().end(2).abort(1).deliver();
    expect(bad.docs()).toEqual(both({ rows: [a, b, c, nine] }));
    expect(bad.faults()).toEqual([]);
  });
});

describe('directed: moves, what comes again, and what is owed', () => {
  const four = { rows: ['1', '2', '3', '4'].map((id) => row(id, `t${id}`)) };
  const ids = (doc: Rec) => rowIds(doc).join('');
  const tick: Act = { t: 'tick', at: 'A' };
  const move = (w: 'top' | 'bottom', id: string): Write => ({ w, id });

  it('a later move of a row stands over an older one, plain, saved, and of the same transaction', () => {
    for (const keyed of [true, false])
      for (const txn of [undefined, 1, 2]) {
        const s = (
          moves: Rules['moves'] = 'one',
          beside: Rules['beside'] = 'as-seen',
        ) =>
          new Scene(four, keyed, { ...RULES, moves, beside })
            .a(move('top', '3'), 1)
            .a(move('bottom', '3'), txn)
            .act(...(txn === 2 ? [over('end', 2), tick] : []));
        expect(ids(s().docs()[0])).toBe('1243');
        expect(s().faults()).toEqual([]);
        const saved = s().end(1).deliver();
        expect([saved.docs().map(ids), saved.lost()]).toEqual([
          ['1243', '1243'],
          0,
        ]);
        if (txn !== 1)
          expect(s('all', 'as-made').faults()).toContain(
            txn ? MOVES : NOT_WRITTEN,
          );
      }
  });
  it('a saved move of a row a peer has taken out is named', () => {
    const s = new Scene(four, true)
      .a(move('top', '3'), 1)
      .b({ w: 'cut', id: '3' })
      .end(1)
      .deliver();
    expect(namedBy(s)).toEqual(['lost rows/3']);
  });
  it('a row put in after every row that was kept goes to the very end', () => {
    const s = new Scene(four, true)
      .a({ w: 'push', id: 'n', v: 'T' }, 1)
      .b({ w: 'push', id: 'b', v: 'B' });
    expect(ids(s.docs()[0])).toBe('1234bn');
  });
  it('with no key a row that comes back is the same one at its index alone', () => {
    const s = (back: Write) =>
      new Scene(four)
        .a(cell('4', 't', 'T'), 1)
        .b({ w: 'cut', id: '4' })
        .b(back)
        .end(1)
        .deliver();
    const at = (i: number) =>
      all((rows) => [...rows.slice(0, i), four.rows[3], ...rows.slice(i)]);
    expect([namedBy(s(at(3))), namedBy(s(at(0)))]).toEqual([[], ['lost rows']]);
    expect(s(at(3)).docs()[1]).toEqual({
      rows: [...four.rows.slice(0, 3), row('4', 'T')],
    });
  });
  it('a saved delete of a field puts a row back without it, as two replicas with no transaction do', () => {
    const drop: Write = { w: 'in-row', id: 1, p: 'u' };
    const start = { rows: [row(1, 'a', { u: 'u' }), row(2, 'b')] };
    const held = new Scene(start, true).a(drop, 1).b({ w: 'cut', id: 1 });
    expect(held.faults()).toEqual([]);
    const bare = new Scene(start, true)
      .a(drop)
      .act({ t: 'write', at: 'B', w: { w: 'cut', id: 1 } });
    expect(bare.faults()).toEqual([]);
    const without = (doc: Rec) => content(doc);
    expect(held.docs().map(without)).toEqual(
      both({ rows: [row(1, 'a'), row(2, 'b')] }).map(without),
    );
    expect(bare.docs().map(without)).toEqual(held.docs().map(without));
  });
  it('what an abort takes from a saved transaction is named when that one is published', () => {
    const s = new Scene(four, true)
      .a({ w: 'push', id: 'n', v: 'T1' }, 1)
      .a(cell('n', 't', 'T2'), 2)
      .end(2)
      .abort(1);
    const a = s.w.at('A');
    expect([a.lost.length, a.behind()]).toEqual([0, true]);
    s.act(tick);
    expect([namedBy(s), a.behind()]).toEqual([['lost rows/n/t'], false]);
  });
  it('a destroy drops the open ones first: what was saved in them is lost and named, a rider too', () => {
    const s = new Scene(four, true)
      .a({ w: 'push', id: 'n', v: 'T1' }, 1)
      .a(cell('n', 't', 'T2'), 2)
      .a(cell('n', 'u', 'plain'))
      .a(cell('1', 't', 'T2'), 2)
      .end(2)
      .act({ t: 'destroy', at: 'A' });
    const a = s.w.at('A');
    expect([a.lost, a.dropped].map((l) => l.map((x) => x.at))).toEqual([
      [['rows/n/t']],
      [['rows/n/u']],
    ]);
    expect(s.sent()).toHaveLength(1);
  });
  it('a write of a third replica that a snapshot lacks is taken when it comes again', () => {
    const s = new Scene({ x: 0 }, true, RULES, 3).act(
      by('C', set('x', 'c')),
      hydrate('A', 'C'),
      hydrate('A', 'B'),
    );
    expect(s.docs()[0]).toEqual({ x: 0 });
    expect(s.faults()).toEqual([]);
    expect(s.docs()).toEqual(both({ x: 'c' }));
  });
  it('the same where the snapshot has an older write of it', () => {
    const s = new Scene({ x: 0, y: 0 }, true, RULES, 3)
      .act(by('C', set('x', 'c')))
      .pass('C', 'B')
      .act(by('C', set('y', 'c')), hydrate('A', 'C'), hydrate('A', 'B'));
    expect(s.docs()[0]).toEqual({ x: 'c', y: 0 });
    expect(s.faults()).toEqual([]);
    expect(s.docs()).toEqual(both({ x: 'c', y: 'c' }));
  });
  it('what a snapshot brings under an intent is hidden, and not cited', () => {
    const s = new Scene({ x: 0 })
      .a(set('x', 'T'), 1)
      .act(by('B', set('x', 'b')), hydrate('A', 'B'))
      .a(set('x', 'p'));
    expect(s.live('x')).toBe('AB');
    expect(s.faults()).toEqual([]);
  });
  it('a saved key write whose other transaction has aborted is named, also where it was all there is', () => {
    const s = new Scene(four, true)
      .a(cell('1', 't', 'T1'), 1)
      .a(cell('1', 'id', '9'), 2)
      .abort(1)
      .end(2);
    expect([s.w.at('A').behind(), s.lost()]).toEqual([true, 0]);
    s.act(tick);
    expect(namedBy(s).join()).toContain('rows/9');
    expect(s.faults()).toEqual([]);
    expect(s.docs()).toEqual(both(four));
  });
  it('a hidden write is not cited, also once a third replica has written over it', () => {
    const s = new Scene({ x: 0 }, false, RULES, 3)
      .a(set('x', 'T'), 1)
      .b(set('x', 'b'))
      .act(by('C', set('x', 'c')))
      .pass('C', 'A')
      .a(set('x', 'p'));
    expect(s.live('x')).toBe('ABC');
    expect(s.faults()).toEqual([]);
  });
  it('an own write under an older frontier is seen, and a write deep in a row put in is taken into it', () => {
    const s = new Scene({ a: { b: 0 } }).act(
      { t: 'mark', at: 'A' },
      by('A', set('a.b', 1)),
      by('A', set('a', 'leaf'), undefined, { scoped: true }),
      by('A', set('a', { c: 1 }), undefined, { scoped: true }),
    );
    expect(s.faults()).toEqual([]);
    expect(s.docs()).toEqual(both({ a: { c: 1 } }));
    const deep = new Scene({ rows: [{ id: '1', s: { k: 0 } }] }, true)
      .a({ w: 'cut', id: '1' }, 1)
      .a(
        all((rows) => [...rows, { id: '1', s: { k: 'T' } }]),
        1,
      )
      .a({ w: 'in-row', id: '1', p: 's.k', v: 'p' });
    expect(deep.docs()[0]).toEqual({ rows: [{ id: '1', s: { k: 'p' } }] });
    expect(deep.faults()).toEqual([]);
  });
});

// ── where a rule leaves a promise unkept ────────────────────────────────────

describe('directed: what the replica itself has published at a target is seen there', () => {
  const s = (ownSent: Rules['ownSent']) =>
    new Scene({ a: { b: 'b0' } }, false, { ...RULES, ownSent })
      .a(set('a.b', 'first'), 2)
      .a({ w: 'delete', p: 'a' }, 3)
      .a(set('a', { b: 'last' }), 1)
      .end(2)
      .deliver()
      .end(3)
      .deliver();

  it('three transactions on one record, ended in order: the one published last stands', () => {
    const seen = s('seen');
    expect(seen.docs()).toEqual([{ a: { b: 'last' } }, {}]);
    expect(seen.faults()).toEqual([]);
    expect(seen.docs()).toEqual(both({ a: { b: 'last' } }));
  });

  it('under the view its author had, the first one shows through the record of the last', () => {
    const made = s('as-made');
    expect(made.docs()).toEqual([{ a: { b: 'last' } }, {}]);
    expect(made.faults()).toEqual([
      MOVES,
      'P6 a saved value is lost to an older write of its author',
    ]);
    expect(made.docs()).toEqual(both({ a: { b: 'first' } }));
  });
});

describe('directed: a write below a place where the value of an older intent has no record', () => {
  const start = { a: { n: { k: 0, j: 0 }, m: 0 } };
  /** T2 sets the record anew, with a leaf at `n` or with no `n`; T1 puts a record there. */
  const s = (deep: Rules['deep'], value: Rec, txn?: number) => {
    const one = new Scene(start, false, { ...RULES, deep })
      .a({ w: 'delete', p: 'a' }, 2)
      .a(set('a', value), 2)
      .a(set('a', { ...value, n: { k: 1 } }), 1)
      .a(set('a.n.k', 2), txn)
      .abort(1);
    return (txn ? one.end(txn) : one).deliver();
  };
  const VALUES: readonly Rec[] = [{ n: 5, x: 1 }, { x: 1 }];

  it('the value takes in the write alone; a leaf it held there is named at the good end, a gap is not', () => {
    for (const value of VALUES)
      for (const txn of [undefined, 3]) {
        const put = s('alone', value, txn);
        expect(put.docs()).toEqual([
          { a: { x: 1, n: { k: 2 } } },
          { a: { n: { k: 2, j: 0 }, m: 0 } },
        ]);
        expect(put.w.at('A').unmade).toEqual([]);
        expect(put.faults()).toEqual([]);
        expect(put.w.at('A').unmade).toEqual(
          'n' in value ? [{ made: 1, txn: 2, why: 'undone', at: ['a/n'] }] : [],
        );
        expect(put.docs()).toEqual(both({ a: { x: 1, n: { k: 2 } } }));
      }
  });

  it('with what the base holds there it shows what nobody wrote, and names a gap', () => {
    for (const value of VALUES) {
      const put = s('with-base', value);
      expect(put.docs()[0]).toEqual({ a: { x: 1, n: { k: 2, j: 0 } } });
      put.b(set('a.n.j', 'B'));
      expect(put.faults()).toContain(FOREIGN);
      expect(put.docs()).toEqual(both({ a: { x: 1, n: { k: 2, j: 0 } } }));
    }
  });

  it('a later delete puts nothing in, and names nothing', () => {
    for (const value of VALUES) {
      const put = new Scene(start)
        .a({ w: 'delete', p: 'a' }, 2)
        .a(set('a', value), 2)
        .a(set('a', { ...value, n: { k: 1 } }), 1)
        .a({ w: 'delete', p: 'a.n.k' })
        .abort(1);
      expect(put.faults()).toEqual([]);
      expect(put.w.at('A').unmade).toEqual([]);
      expect(put.docs()).toEqual(both({ a: value }));
    }
  });

  it('where its transaction has put a record there itself since, the older value is left', () => {
    const put = new Scene(start)
      .a({ w: 'delete', p: 'a' }, 2)
      .a(set('a', { n: 5 }), 2)
      .a(set('a.n', { q: 1 }), 2)
      .a(set('a.n.k', 'plain'));
    expect(put.docs()[0]).toEqual({ a: { n: { q: 1, k: 'plain' } } });
    expect(put.faults()).toEqual([]);
    expect(put.w.at('A').unmade).toEqual([]);
    expect(put.docs()).toEqual(both({ a: { n: { q: 1, k: 'plain' } } }));
  });

  it('and when that one aborts, nothing of it is left and nothing is named', () => {
    for (const value of VALUES) {
      const put = s('alone', value).abort(2);
      expect(put.faults('abort')).toEqual([]);
      expect(put.docs()).toEqual(both({ a: { n: { k: 2, j: 0 }, m: 0 } }));
      expect(put.w.at('A').unmade).toEqual([]);
    }
  });

  it('left as it is, the older value takes the later write away', () => {
    for (const value of VALUES)
      for (const txn of [undefined, 3]) {
        const left = s('left', value, txn);
        expect(left.faults()).toHaveLength(1);
        expect(left.docs()).toEqual(both({ a: value }));
      }
  });
});

/** What A has named in the end: what did not survive, what was ended, what was dropped. */
const namedBy = (s: Scene): string[] => {
  const { lost, unmade, dropped } = s.w.at('A');
  const tell = (what: string, list: readonly Lost[]) =>
    list.flatMap((l) => l.at.map((at) => `${what} ${at}`));
  return [
    ...tell('lost', lost),
    ...tell('ended', unmade),
    ...tell('dropped', dropped),
  ];
};

describe('directed: one side of each switch keeps the write, the other loses or misnames it', () => {
  const del = (p: string): Write => ({ w: 'delete', p });
  const cut = (id: Val): Write => ({ w: 'cut', id });
  const push = (id: Val, v: Val): Write => ({ w: 'push', id, v });
  const top = (id: Val): Write => ({ w: 'top', id });
  const archive = (id: Val): Write => ({ w: 'archive', id });
  const within = (id: Val, p: string, v?: Val): Write => ({
    w: 'in-row',
    id,
    p,
    v,
  });
  const rows = (...ids: number[]): Rec => ({
    rows: ids.map((i) => row(i, `t${i}`)),
  });
  const nested: Rec = {
    rows: [row(1, 't1', { s: { k: 'k0', j: 'j0' } }), row(2, 't2')],
  };
  const deep: Rec = { a: { n: { k: 0, j: 0 }, m: 0 } };
  /** T2 sets the record anew, T1 puts a record at `n`, a write goes in there, T1 aborts. */
  const over =
    (value: Rec, w: Write = set('a.n.k', 2)) =>
    (s: Scene) =>
      s
        .a(del('a'), 2)
        .a(set('a', value), 2)
        .a(set('a', { ...value, n: { k: 1 } }), 1)
        .a(w)
        .abort(1);

  type Pin = readonly [
    string,
    Rec,
    (s: Scene) => Scene,
    Rec,
    readonly string[],
    Partial<Rules>,
    string,
    ('end' | 'abort')?,
  ];
  const PINS: readonly Pin[] = [
    [
      'a field put in a row another transaction added waits for it, whichever ends first',
      rows(1, 2),
      (s) =>
        s
          .a(push(9, 'T1'), 1)
          .a(cell(9, 'note', 'T2'), 2)
          .end(2)
          .deliver(),
      {
        rows: [...(rows(1, 2)['rows'] as Val[]), row(9, 'T1', { note: 'T2' })],
      },
      [],
      { needs: 'as-shown' },
      SHOWN_LOST,
    ],
    [
      'two rows put elsewhere: the second waits for the record the first one made',
      rows(1, 2, 3),
      (s) => s.a(archive(2), 1).a(archive(1), 2).end(2).deliver(),
      { rows: [row(3, 't3')], old: { 1: row(1, 't1'), 2: row(2, 't2') } },
      [],
      { needs: 'as-shown' },
      SHOWN_LOST,
    ],
    [
      'a record taken out, put again by another, written in by the first: it waits',
      { a: { b: 0 } },
      (s) =>
        s
          .a(del('a'), 2)
          .a(set('a', { b: 1 }), 1)
          .a(set('a.b', 2), 2)
          .end(2),
      { a: { b: 2 } },
      [],
      { needs: 'as-shown' },
      SHOWN_LOST,
    ],
    [
      'a plain delete of a field only an intent has is taken into the intent',
      { x: 0 },
      (s) => s.a(set('r', { k: 1, m: 2 }), 1).a(del('r.m')),
      { x: 0, r: { k: 1 } },
      [],
      { clears: 'nothing' },
      NOT_WRITTEN,
    ],
    [
      'the same by a set of the record without it',
      { x: 0 },
      (s) => s.a(set('r', { k: 1, m: 2 }), 1).a(set('r', { k: 1 })),
      { x: 0, r: { k: 1 } },
      [],
      { clears: 'nothing' },
      NOT_WRITTEN,
    ],
    [
      'the same of a row of a list only an intent has',
      { x: 0 },
      (s) => s.a(set('rows', [row(1, 'a'), row(2, 'b')]), 1).a(cut(1)),
      { x: 0, rows: [row(2, 'b')] },
      [],
      { clears: 'nothing' },
      NOT_WRITTEN,
    ],
    [
      'and after an abort there is nothing to name',
      { x: 0 },
      (s) => s.a(set('r', { k: 1, m: 2 }), 1).a(del('r.m')),
      { x: 0 },
      [],
      { clears: 'nothing' },
      NOT_WRITTEN,
      'abort',
    ],
    [
      'an own write in a record a rider put there goes out after that rider',
      { x: 0 },
      (s) =>
        s
          .a(set('r', { k: 1 }), 1)
          .a(set('r.s', { k: 1 }))
          .a(set('r.s.k', 2), 1),
      { x: 0, r: { k: 1, s: { k: 2 } } },
      [],
      { inRider: 'after' },
      SHOWN_LOST,
    ],
    [
      'the same in a row',
      rows(1),
      (s) =>
        s
          .a(push(9, 'T'), 1)
          .a(cell(9, 's', { k: 1 }))
          .a(within(9, 's.k', 2), 1),
      { rows: [row(1, 't1'), row(9, 'T', { s: { k: 2 } })] },
      [],
      { inRider: 'after' },
      SHOWN_LOST,
    ],
    [
      'a row that is there is not put back for a place in it that is gone',
      nested,
      (s) =>
        s
          .a(within(1, 's.k', 'T'), 1)
          .b(cell(1, 't', 'B'))
          .b(within(1, 's')),
      { rows: [row(1, 'B'), row(2, 't2')] },
      ['lost rows/1/s/k'],
      { back: 'also-there' },
      FOREIGN,
    ],
    [
      'nor is one its own transaction took out',
      nested,
      (s) =>
        s
          .a(cut(1), 2)
          .a(push(1, 'T1'), 1)
          .a(cell(1, 't', 'T2'), 2)
          .abort(1),
      { rows: [row(2, 't2')] },
      ['lost rows/1/t'],
      { back: 'also-there' },
      'P6 what a saved write took out is neither taken out nor named',
    ],
    [
      'a gap in an older value takes in the write, and nothing of the base',
      deep,
      (s) => over({ x: 1 })(s).b(set('a.n.j', 'B')),
      { a: { x: 1, n: { k: 2 } } },
      [],
      { deep: 'with-base' },
      FOREIGN,
    ],
    [
      'a leaf there is ended, and is named',
      deep,
      (s) => over({ n: 5, x: 1 })(s).b(set('a.n.j', 'B')),
      { a: { x: 1, n: { k: 2 } } },
      ['ended a/n'],
      { deep: 'with-base' },
      FOREIGN,
    ],
    [
      'also beside a peer that takes the record out',
      deep,
      (s) => over({ x: 1 })(s).b(del('a')),
      { a: { x: 1, n: { k: 2 } } },
      [],
      { deep: 'with-base' },
      UNTRUE,
    ],
    [
      'a later delete puts nothing in',
      deep,
      over({ n: 5, x: 1 }, del('a.n.k')),
      { a: { n: 5, x: 1 } },
      [],
      { deep: 'with-base' },
      UNTRUE,
    ],
    [
      'an older value its own transaction has written into since is left',
      deep,
      (s) =>
        s
          .a(del('a'), 2)
          .a(set('a', { n: 5 }), 2)
          .a(set('a', { n: { k: 1 } }), 2)
          .a(set('a.n.k', 2)),
      { a: { n: { k: 2 } } },
      [],
      { deep: 'with-base' },
      UNTRUE,
    ],
    [
      'a row put in anew takes in what a record in it takes, by the key of the row',
      nested,
      (s) =>
        s
          .a(cut(1), 2)
          .a(push(1, 'T2'), 2)
          .a(cell(1, 's', { k: 'T1' }), 1)
          .a(within(1, 's.k', 'new'), 3)
          .abort(1)
          .end(3),
      { rows: [row(2, 't2'), row(1, 'T2', { s: { k: 'new' } })] },
      [],
      { met: 'by-keys' },
      'P6 a saved value is lost to an older write of its author',
    ],
    [
      'an older edit that a removal hides is met at its row, not anywhere in the list',
      nested,
      (s) =>
        s
          .a(within(1, 's.k', 'T3'), 3)
          .a(within(1, 's'), 2)
          .a(cell(1, 's', { k: 'plain' })),
      { rows: [row(1, 't1', { s: { k: 'plain' } }), row(2, 't2')] },
      [],
      { met: 'by-keys' },
      'P2 a published value is lost to an older write of its author',
    ],
    [
      'a row put after one that is gone since stays before those that were after it',
      rows(1, 2, 3),
      (s) => s.a({ w: 'after', id: 8, v: 'T', row: 1 }, 1).b(cut(1)),
      { rows: [row(8, 'T'), row(2, 't2'), row(3, 't3')] },
      [],
      { alone: 'end' },
      'P5 a held move is not shown',
    ],
    [
      'a list its transaction takes out takes the row it had put in along',
      rows(1),
      (s) =>
        s
          .a(push(9, 'T'), 1)
          .a(del('rows'), 1)
          .a(set('rows', [row(5, 'p')])),
      { rows: [row(5, 'p')] },
      [],
      { list: 'leaves-rows' },
      NOT_WRITTEN,
    ],
    [
      'a plain list written where another had taken the list out ends the row put in there',
      rows(1),
      (s) =>
        s
          .a(push(9, 'T'), 1)
          .a(del('rows'), 2)
          .a(set('rows', [row(5, 'p')])),
      { rows: [row(5, 'p')] },
      [],
      { list: 'leaves-rows' },
      NOT_WRITTEN,
    ],
    [
      'a delete below a removal does not end it',
      { a: { n: { z: 0, y: 0 } } },
      (s) =>
        s
          .a(del('a.n'), 2)
          .a(set('a.n', { z: 1 }), 3)
          .a(del('a.n.z'))
          .abort(3),
      { a: {} },
      [],
      { ends: 'any' },
      UNTRUE,
    ],
    [
      'a removal that finds nothing left to take out is over, and is not named',
      { a: { n: { k: 0 } } },
      (s) => s.a(del('a.n.k'), 1).b(del('a.n')),
      { a: {} },
      [],
      { moot: 'named' },
      UNTRUE,
    ],
    [
      'inside one transaction a detached removal above a later write is over',
      { a: { n: { q: { z: 0 } } } },
      (s) =>
        s
          .a(del('a.n.q'), 3)
          .b(set('a', {}))
          .a(set('a', { n: { q: { z: 'T2' } } }), 2)
          .a(set('a.n.q', { z: 'T3', y: 'T3' }), 3),
      { a: { n: { q: { z: 'T3', y: 'T3' } } } },
      [],
      { within: 'waits' },
      SHOWN_LOST,
    ],
  ];
  for (const [name, start, make, doc, names, off, speaks, how] of PINS)
    it(name, () => {
      const s = (rules: Partial<Rules>) =>
        make(
          new Scene(start, 'rows' in start || name.includes('row'), {
            ...RULES,
            ...rules,
          }),
        );
      const kept = s({});
      expect(kept.faults(how)).toEqual([]);
      expect(kept.docs()).toEqual(both(doc));
      expect(namedBy(kept)).toEqual(names);
      expect(s(off).faults(how)).toContain(speaks);
    });

  it('a row put in under the key of one a peer has taken out hides no removal: a later write cites it', () => {
    const s = new Scene(rows(1, 2), true)
      .a(set('rows', []), 2)
      .a(set('rows', [row(1, 'T1')]), 1)
      .b(set('rows', []))
      .a(set('rows', { k: 'plain' }));
    expect(s.faults()).toEqual([]);
    expect(s.docs()).toEqual(both({ rows: { k: 'plain' } }));
  });

  it('a row put in over a held removal hides what the removal hid, also once that one is ended', () => {
    const s = new Scene(rows(1, 2), true)
      .a(cut(2), 1)
      .b({ w: 'cell', id: 2, f: 'x', v: 'B' })
      .a({ w: 'push', id: 2, v: 'T3' }, 3)
      .a({ w: 'cell', id: 2, f: 'y', v: 'plain' })
      .a({ w: 'cell', id: 2, f: 't', v: 'plain' });
    expect(s.w.at('A').ended.map((l) => l.txn)).toEqual([1]);
    expect(s.faults()).toEqual([]);
  });

  it('two plain writes that wait, one in the list of the other: a row with no key is there once', () => {
    const s = new Scene(rows(1, 2))
      .a(del('rows'))
      .a(set('rows', 'T1'), 1)
      .a(set('rows', []))
      .a({ w: 'push', id: 9, v: 'plain' });
    expect(s.faults()).toEqual([]);
    expect(s.docs()).toEqual(both({ rows: [{ id: 9, t: 'plain' }] }));
  });

  it('a saved edit in a waiting row that is in a waiting list: both go before it', () => {
    const s = new Scene(rows(1), true)
      .a(del('rows'))
      .a(set('rows', 'T1'), 1)
      .a(set('rows', []))
      .a({ w: 'push', id: 1, v: 'plain' })
      .a({ w: 'cell', id: 1, f: 't', v: 'T1' }, 1);
    expect(s.faults()).toEqual([]);
    expect(s.docs()).toEqual(both({ rows: [{ id: 1, t: 'T1' }] }));
    expect(namedBy(s)).toEqual([]);
  });

  it('a transaction that waits for two that are inside each other goes after them, and loses nothing', () => {
    const s = new Scene({ a: {} })
      .a(set('a.x', { k: 'T3' }), 3)
      .a(set('a.n', { q: 'T1' }), 1)
      .a(set('a.x.y', 'T1'), 1)
      .a(set('a.n.p', 'T3'), 3)
      .a(set('a.n.q', 'T2'), 2)
      .end(2, 3, 1);
    expect(s.faults()).toEqual([]);
    expect(s.w.at('A').lost.map((l) => l.txn)).toEqual([3]);
    expect(s.docs()[0]).toMatchObject({ a: { n: { q: 'T2' } } });
  });

  it('a waiting plain write that a later saved row is put in over is gone, and named', () => {
    const s = new Scene(rows(1, 2), true)
      .a(del('rows'))
      .a(set('rows', []), 1)
      .a(set('rows', { k: 'plain' }))
      .a(set('rows', [row(1, 'T2')]), 2)
      .a({ w: 'push', id: 3, v: 'T1' }, 1)
      .abort(2);
    expect(s.docs()[0]).toEqual({ rows: { k: 'plain' } });
    expect(s.faults()).toEqual([]);
    expect(s.docs()).toEqual(both({ rows: [{ id: 3, t: 'T1' }] }));
    expect(s.w.at('A').lost.map((l) => [l.txn, l.at])).toEqual([
      [null, ['rows']],
    ]);
  });

  it('a waiting plain removal is ended, and named, by a later plain write below it', () => {
    const s = new Scene(rows(1, 2, 3), true)
      .a(archive(3), 2)
      .a(archive(2))
      .a(push(2, 'T3'), 3)
      .a({ w: 'cell', id: 2, f: 'u', v: 'plain' })
      .abort(3);
    const doc = {
      rows: [row(1, 't1'), row(2, 't2', { u: 'plain' })],
      old: { 2: row(2, 't2'), 3: row(3, 't3') },
    };
    expect(s.docs()[0]).toEqual(doc);
    expect(s.faults()).toEqual([]);
    expect(s.docs()).toEqual(both(doc));
    expect(namedBy(s)).toEqual(['lost rows/2']);
  });

  it('two inside each other: a plain write in both goes out with the second, and is not named', () => {
    const s = new Scene({ a: {} })
      .a(set('a.s', 'T3'), 3)
      .a(set('a.s', { k: 'T1' }), 1)
      .a(set('a.s.q', { z: 'T3' }), 3)
      .a(set('a.s.q.z', 'plain'))
      .end(3, 1);
    expect(s.faults()).toEqual([]);
    expect(s.docs()).toEqual(
      both({ a: { s: { k: 'T1', q: { z: 'plain' } } } }),
    );
    expect(namedBy(s)).toEqual(['lost a/s/q']);
  });

  it('two inside each other: a removal of what the second never had there is over, not lost', () => {
    const s = new Scene({ a: { n: { j: 0 } } })
      .a(del('a'), 2)
      .a(set('a', {}), 3)
      .a(set('a.n', { k: 'T1' }), 1)
      .a(set('a.n.j', 'T3'), 3)
      .a(set('a', { n: { k: 'T3' } }), 3);
    s.end(2, 3, 1);
    expect(s.faults()).toEqual([]);
    expect(s.docs()).toEqual(both({ a: { n: { k: 'T1' } } }));
    expect(namedBy(s)).toEqual(['lost a/n/k']);
  });

  it('inside one transaction a row that is moved and then taken out leaves the others where they were put', () => {
    const s = new Scene(rows(1, 2, 3), true)
      .a(top(2), 1)
      .a({ w: 'after', id: 4, v: 'T', row: 1 }, 1)
      .a(cut(1), 1);
    const doc = { rows: [row(2, 't2'), row(4, 'T'), row(3, 't3')] };
    expect(s.docs()[0]).toEqual(doc);
    expect(s.faults()).toEqual([]);
    expect(s.docs()).toEqual(both(doc));
    expect(namedBy(s)).toEqual([]);
  });

  it('a saved write that left the row as it was does not put it back: the removal stands', () => {
    const s = new Scene(rows(1, 2), true)
      .a({ w: 'cell', id: 1, f: 't', v: 't1' }, 1)
      .b(cut(1));
    expect(s.faults()).toEqual([]);
    expect(s.docs()).toEqual(both(rows(2)));
    expect(namedBy(s)).toEqual([]);
    expect(s.sent()).toEqual([]);
  });

  it('a row its own transaction moved and took out, and a peer too: the move is over, not lost', () => {
    const s = new Scene(rows(1, 2, 3), true)
      .a(top(3), 1)
      .a(cut(3), 1)
      .b(cut(3));
    expect(s.faults()).toEqual([]);
    expect(s.docs()).toEqual(both(rows(1, 2)));
    expect(namedBy(s)).toEqual([]);
  });

  it("an intent another transaction's removal hides was seen: a later write there ends it", () => {
    const s = new Scene({ a: { n: { k: 0 } } })
      .a(set('a.n.k', 1), 1)
      .a(del('a.n'), 2)
      .a(set('a.n', { k: 2 }));
    expect(s.docs()[0]).toEqual({ a: { n: { k: 2 } } });
    expect(s.faults()).toEqual([]);
    expect(s.docs()).toEqual(both({ a: { n: { k: 2 } } }));
  });

  it('the same where what it was made in is gone, and the older removal hides it', () => {
    const s = new Scene({ a: { n: { k: 0 } } })
      .a(del('a.n'), 2)
      .a(set('a.n', {}), 3)
      .a(set('a.n.k', 1), 1)
      .abort(3)
      .a(set('a.n', { k: 2 }));
    expect(s.docs()[0]).toEqual({ a: { n: { k: 2 } } });
    expect(s.faults()).toEqual([]);
    expect(s.docs()).toEqual(both({ a: { n: { k: 2 } } }));
  });

  it('a waiting plain write its author did not see waits under a later one, as an intent does', () => {
    const s = new Scene({ a: {} })
      .a(set('a.n', {}), 1)
      .a(set('a.n.k', 1))
      .b(del('a'))
      .a(set('a', { n: { k: 2 } }));
    expect(s.docs()[0]).toEqual({ a: { n: { k: 1 } } });
    expect(s.faults()).toEqual([]);
    expect(s.docs()).toEqual(both({ a: { n: { k: 1 } } }));
  });

  it('a plain write waits for the transaction that put its place there last', () => {
    const s = new Scene({ a: {} })
      .a(set('a.n', {}), 1)
      .a(del('a.n'), 2)
      .a(set('a.n', {}), 3)
      .a(set('a.n.k', 1))
      .end(1)
      .abort(3);
    expect(s.w.at('A').dropped.map((l) => l.at)).toEqual([['a/n/k']]);
    expect(s.faults()).toEqual([]);
  });

  it('two inside each other: a removal of what the second put is named, for it is back', () => {
    const s = new Scene({ a: {} })
      .a(set('a.x', {}), 2)
      .a(set('a.n', { k: 1, q: 1 }), 1)
      .a(set('a.x.y', 1), 1)
      .a(del('a.n.k'), 2)
      .end(2, 1);
    expect(s.faults()).toEqual([]);
    expect(s.docs()).toEqual(both({ a: { x: { y: 1 }, n: { k: 1, q: 1 } } }));
    expect(namedBy(s)).toEqual(['lost a/n/k']);
  });
});

describe('a plain write waits only for a transaction that still holds something', () => {
  const [a, b] = [row(1, 'a'), row(2, 'b')];
  const cut = (id: Val): Write => ({ w: 'cut', id });
  /** The one row an intent gave is taken out again; the other row of that write has waited. */
  const one = (emptied: Rules['emptied'] = 'sent') =>
    new Scene({ rows: [a] }, true, { ...RULES, emptied })
      .a(set('rows', []))
      .a(set('rows', [row(1, 'T2')]), 2)
      .a(set('rows', [row(1, 'plain'), row(9, 'plain')]))
      .a(cut(1));
  const nine = { rows: [row(9, 'plain')] };
  const told = (s: Scene) => {
    const r = s.w.at('A');
    return [r.holding(), r.behind(), r.held.length];
  };

  it('it is sent once nothing it waited for holds anything; waiting on, nothing says so', () => {
    const sent = one();
    expect(told(sent)).toEqual([false, true, 1]);
    sent.act({ t: 'tick', at: 'A' });
    expect([sent.docs()[0], sent.w.at('A').settled()]).toEqual(both(nine));
    expect(told(sent)).toEqual([false, false, 0]);
    expect(sent.faults()).toEqual([]);
    expect(sent.docs()).toEqual(both(nine));
    const waits = one('waits');
    expect(told(waits)).toEqual([false, false, 1]);
    expect(waits.faults()).toEqual([UNREAD]);
  });

  it('an abort after that takes nothing of it; waiting on, it does', () => {
    const sent = one().abort(2);
    expect(sent.faults('abort')).toEqual([]);
    expect(sent.docs()).toEqual(both(nine));
    expect(namedBy(sent)).toEqual([]);
    const waits = one('waits').abort(2).deliver();
    expect(waits.docs()).toEqual(both({ rows: [] }));
    expect(namedBy(waits)).toEqual(['dropped rows/9']);
  });

  it('the transaction writes in that list again: the row is no longer its own to undo', () => {
    const again = () =>
      one()
        .a(cell(9, 't', 'T2'), 2)
        .a({ w: 'push', id: 8, v: 'T2' }, 2);
    const saved = again();
    expect(told(saved)).toEqual([true, false, 2]);
    expect(saved.faults()).toEqual([]);
    expect(saved.docs()).toEqual(both({ rows: [row(9, 'T2'), row(8, 'T2')] }));
    const aborted = again().abort(2);
    expect(aborted.faults('abort')).toEqual([]);
    expect(aborted.docs()).toEqual(both(nine));
    expect(namedBy(aborted)).toEqual([]);
  });

  it('its other part was written over by the transaction, which then aborts: that part stays gone', () => {
    const s = new Scene({ rows: [a] }, true)
      .a(set('rows', []))
      .a(set('rows', [row(1, 'T2')]), 2)
      .a(set('rows', [row(1, 'plain'), row(9, 'plain')]))
      .a(cut(1), 2)
      .abort(2);
    expect(s.faults()).toEqual([]);
    expect(s.docs()).toEqual(both(nine));
    expect(s.w.named.has(COVERED)).toBe(true);
    expect(namedBy(s)).toEqual([]);
  });

  it('it is sent as well where publishing another transaction ends the last it waited for', () => {
    const s = new Scene({ x: 0, rows: [a] }, true)
      .a(set('rows', []))
      .a(set('rows', [row(1, 'T2')]), 2)
      .a(set('rows', [row(1, 'plain'), row(9, 'plain')]))
      .a(set('x', 'T2'), 2)
      .a(cut(1), 2)
      .a(set('x', 'T1'), 1)
      .end(1)
      .act({ t: 'tick', at: 'A' });
    expect(s.w.at('A').held).toEqual([]);
    expect(s.w.at('A').settled()).toEqual({ x: 'T1', ...nine });
    expect(s.faults()).toEqual([]);
  });

  it('one of two it waited for holds nothing any more: it waits for the other alone', () => {
    const two = () =>
      new Scene({ rows: [a, b] }, true)
        .a({ w: 'push', id: 8, v: 'T1' }, 1)
        .a({ w: 'push', id: 9, v: 'T2' }, 2)
        .a(all((r) => r.map((x) => (x['id'] === 2 ? x : { ...x, t: 'p' }))))
        .a(cut(8));
    const [p1, p9] = [row(1, 'p'), row(9, 'p')];
    // the abort of the empty one does not touch it
    const first = two().abort(1).deliver();
    expect(first.docs()).toEqual([{ rows: [p1, b, p9] }, { rows: [a, b] }]);
    expect(told(first)).toEqual([true, false, 3]);
    expect(first.faults()).toEqual([]);
    expect(first.docs()).toEqual(both({ rows: [p1, b, p9] }));
    expect(namedBy(first)).toEqual([]);
    // the abort of the one it still waits for does
    const second = two().end(1).abort(2);
    expect(second.faults()).toEqual([]);
    expect(second.docs()).toEqual(both({ rows: [a, b] }));
    expect(namedBy(second)).toEqual(['dropped rows/1/t', 'dropped rows/9/t']);
  });
});

describe('directed: at, or in, what only an intent provides', () => {
  const start: Rec = { x: 0 };

  it('a plain write at a new place an intent holds rides, and an abort undoes it: the first cost', () => {
    const s = () =>
      new Scene(start).a(set('note', 'T'), 1).a(set('note', 'plain')).deliver();
    expect(s().docs()).toEqual([{ x: 0, note: 'plain' }, start]);
    const saved = s();
    expect(saved.faults()).toEqual([]);
    expect(saved.docs()).toEqual(both({ x: 0, note: 'plain' }));
    const aborted = s().abort(1);
    expect(aborted.faults()).toEqual([]);
    expect(aborted.docs()).toEqual(both(start));
    expect(namedBy(aborted)).toEqual(['dropped note']);
  });

  it('a saved write there waits; a page that closes with no destroy loses it: the second cost', () => {
    const s = () =>
      new Scene(start)
        .a(set('r', { k: 1 }), 1)
        .a(set('r', { k: 2, m: 3 }), 2)
        .end(2)
        .deliver();
    // all that is sent, and named, should the page close here
    const open = s();
    expect([open.sent(), namedBy(open)]).toEqual([[], []]);
    expect(open.docs()).toEqual([{ x: 0, r: { k: 2, m: 3 } }, start]);
    // and this is how the app can tell before it closes
    expect([open.w.at('A').holding(), open.w.at('A').behind()]).toEqual([
      true,
      true,
    ]);
    const destroyed = s().act({ t: 'destroy', at: 'A' });
    expect(namedBy(destroyed)).toEqual(['lost r/k', 'lost r/m']);
    const saved = s();
    expect(saved.faults()).toEqual([]);
    expect(saved.docs()).toEqual(both({ x: 0, r: { k: 2, m: 3 } }));
  });

  it('`holding` and `behind` over the life of one transaction', () => {
    const s = new Scene(start);
    const told = () => [s.w.at('A').holding(), s.w.at('A').behind()];
    expect(told()).toEqual([false, false]);
    s.a(set('x', 1), 1);
    expect(told()).toEqual([true, false]);
    s.end(1);
    expect(told()).toEqual([false, true]);
    s.deliver();
    expect(told()).toEqual([false, false]);
  });
});

describe('where a rule as written leaves a promise unkept', () => {
  const named = (s: Scene, how: 'end' | 'abort' = 'end') => {
    const faults = s.faults(how);
    return { faults, named: [...s.w.named.keys()] };
  };
  const S = (at: Who, w: Write, txn?: number): Act => ({
    t: 'write',
    at,
    w,
    txn,
  });
  const gone: Write = { w: 'delete', p: 'a' };

  it('where only an intent has the record a write goes into, over a leaf of an older one: it rides, and is dropped and named', () => {
    for (const a of [{ x: 0 }, { n: 0 }] as readonly Rec[]) {
      const s = new Scene({ a })
        .a(gone, 2)
        .a(set('a', { n: 5 }), 2)
        .a(set('a', { n: { k: 1 } }), 1)
        .a(set('a.n.k', 2))
        .abort(1)
        .deliver();
      expect(s.docs()).toEqual([{ a: { n: 5 } }, { a }]);
      expect(s.w.at('A').dropped).toEqual([
        { made: 3, txn: null, why: 'dropped', at: ['a/n/k'] },
      ]);
      expect(s.faults()).toEqual([]);
      expect(s.docs()).toEqual(both({ a: { n: 5 } }));
    }
  });

  it('what came with a hidden write is left uncited too, whichever stands first in the envelope', () => {
    const s = new Scene({ a: { b: 'b0', c: 'c0' } })
      .a(set('a.c', 'v0'), 1)
      .act(
        S('B', set('a', { b: 'v1' })),
        { t: 'tick', at: 'B' },
        S('B', set('a.b', 'v2')),
        { t: 'take', at: 'A', from: 'B' },
      )
      .a(gone, 1)
      .a(set('a', { b: 'v7' }));
    expect(named(s)).toEqual({ faults: [], named: [BESIDE] });
    expect(s.docs()).toEqual(both({ a: { b: 'v2' } }));
  });

  it("a record set again cites nothing of a peer's envelope of which an intent hid one part", () => {
    const s = new Scene({ a: { b: 'b0', c: 'c0' } })
      .a(set('a', { b: 'v0' }), 2)
      .a(set('a', { b: 'v1' }))
      .act(
        S('B', set('a', { b: 'v2' })),
        { t: 'tick', at: 'B' },
        S('B', set('a', { b: 'v3' })),
        { t: 'take', at: 'A', from: 'B' },
      )
      .a(gone, 3)
      .a(set('a', { b: 'v8' }));
    expect(named(s)).toEqual({ faults: [], named: [BESIDE] });
    expect(s.docs()).toEqual(both({ a: { b: 'v3' } }));
  });

  it('a plain write beside a hidden bump loses to it everywhere', () => {
    const s = new Scene({ x: 0 })
      .a(set('x', 'T!'), 1)
      .act({ t: 'write', at: 'B', bump: true, w: set('x', 'B') })
      .pass('B', 'A')
      .a(set('x', 'plain'));
    expect(s.sent()).toEqual([[['set', 'x', 'B', 'plain', 0, '']]]);
    expect(s.deliver().docs()).toEqual(both({ x: 'B' }));
    expect(s.live('x')).toBe('AB');
  });

  it('told by place, a row set aside and told again makes a write its author saw look hidden', () => {
    const start = { rows: [row(1, 'a'), row(2, 'b'), row(3, 'c')] };
    const s = (as: Rules['rows']) =>
      new Scene(start, false, { ...RULES, rows: as })
        .act({ t: 'write', at: 'B', w: cell(3, 't', 'B') })
        .a(cell(2, 't', 'T!'), 1)
        .a({ w: 'first', id: 8, v: 'A' })
        .act({ t: 'write', at: 'B', w: { w: 'first', id: 9, v: 'B' } })
        .act({ t: 'take', at: 'A', from: 'B' }, { t: 'tick', at: 'B' })
        .act({ t: 'take', at: 'A', from: 'B' })
        .a(cell(2, 't', 'plain'));
    expect(s('followed').faults()).toEqual([]);
    expect(s('place').faults()).toEqual([
      'P3 leaves uncited a write its author saw',
    ]);
  });

  it('two transactions each inside what the other added: apart they cannot both be whole', () => {
    const s = new Scene({ rows: [] }, true, { ...RULES, inside: 'owed' })
      .a(
        all((r) => [...r, row(1, 'T1')]),
        1,
      )
      .a(
        all((r) => [...r, row(2, 'T2')]),
        2,
      )
      .a(cell(2, 'u', 'T1 in 2'), 1)
      .a(cell(1, 'u', 'T2 in 1'), 2)
      .end(1, 2)
      .deliver();
    expect(s.docs()).toEqual(
      both({ rows: [row(1, 'T1', { u: 'T2 in 1' }), row(2, 'T2')] }),
    );
    expect([s.lost(), s.w.at('A').behind()]).toEqual([1, false]);
  });

  it("a row the user takes out while a peer's edit of it is hidden stays where it is, with that edit", () => {
    const s = new Scene({ rows: [row(1, 'a'), row(2, 'b')] }, true)
      .a(cell(1, 't', 'T!'), 1)
      .b(cell(1, 't', 'B'))
      .a({ w: 'cut', id: 1 })
      .abort(1)
      .deliver();
    expect(s.docs()).toEqual(both({ rows: [row(1, 'B'), row(2, 'b')] }));
    expect(s.live('rows')).toBe('B');
  });

  it('the known defect: two own writes of one array beside a peer lose the first', () => {
    const start = { rows: [row(1, 'a'), row(2, 'b'), row(3, 'c')] };
    for (const keyed of [true, false])
      for (const txn of [undefined, 1]) {
        const s = new Scene(start, keyed)
          .a(cell(1, 't', 'A'), txn)
          .act({ t: 'tick', at: 'A' })
          .a(cell(2, 'done', 1));
        if (txn) s.end(txn);
        else s.act({ t: 'tick', at: 'A' });
        s.act(
          { t: 'tick', at: 'A' },
          { t: 'write', at: 'B', w: cell(3, 't', 'C') },
        ).deliver();
        const [one, two] = txn ? ['A', undefined] : ['a', 1];
        expect(s.docs()).toEqual(
          both({
            rows: [
              row(1, one),
              row(2, 'b', two ? { done: 1 } : {}),
              row(3, 'C'),
            ],
          }),
        );
        expect(named(s)).toEqual({
          faults: [],
          named: [
            keyed
              ? 'known defect: two own writes of one array beside a peer'
              : "with no key the array's fold keeps one side whole",
          ],
        });
      }
  });

  it('the same defect over three replicas: a write another was made on, beside a third', () => {
    const start = { rows: [row(1, 'a'), row(2, 'b')] };
    const s = new Scene(start, true, RULES, 3)
      .act({ t: 'write', at: 'C', w: cell(1, 't', 'C') })
      .pass('C', 'A')
      .a(cell(2, 't', 'A'))
      .act(
        { t: 'tick', at: 'A' },
        { t: 'write', at: 'B', w: cell(2, 'u', 'B') },
      )
      .deliver();
    expect(s.docs()[0]).toEqual({
      rows: [row(1, 'a'), row(2, 'A', { u: 'B' })],
    });
    expect(named(s).named).toEqual([
      'the same defect over three replicas: a write made on another, beside a third',
    ]);
  });
});

// ── every short history, and random longer ones ─────────────────────────────

const HOWS = ['end', 'mixed', 'abort'] as const;
const LOST = 'a saved write is lost and named';

describe('costs: the rules hold, and the user may still be surprised', () => {
  const del = (p: string): Write => ({ w: 'delete', p });
  const cut = (id: Val): Write => ({ w: 'cut', id });
  const top = (id: Val): Write => ({ w: 'top', id });
  const push = (id: Val, v: Val): Write => ({ w: 'push', id, v });
  const three: Rec = { rows: [1, 2, 3].map((i) => row(i, `t${i}`)) };
  const order = (s: Scene) => rowIds(s.docs()[0]).join('');
  const quiet = (s: Scene, how: 'end' | 'abort' = 'end') => {
    expect(s.faults(how)).toEqual([]);
    return s;
  };

  it('the order of rows: a swap of two is read as a move of one of them, which may be the other', () => {
    // the user put 2 on top of 1; what is held is that 1 goes after 2
    const s = new Scene(three, true).a(top(2), 1).b(cut(2));
    expect(order(s)).toBe('13');
    expect(order(quiet(s))).toBe('13');
    const other = new Scene(three, true).a(top(2), 1).b({ w: 'bottom', id: 2 });
    expect(order(other)).toBe('321');
    expect(order(quiet(other))).toBe('321');
  });

  it('the order of rows: a plain push shows after a row that is held, and the same goes out', () => {
    const s = new Scene(three, true).a(push(8, 'T'), 1).a(push(9, 'plain'));
    expect(order(s)).toBe('12389');
    expect(order(quiet(s))).toBe('12389');
    const tops = new Scene(three, true).a(top(3), 1).a(top(2));
    expect(order(tops)).toBe('231');
    expect(order(quiet(tops))).toBe('231');
  });

  it('the order of rows: a row put after one that its own transaction took out goes to the front', () => {
    // 4 on top is held as 1 after 4; a peer puts 3 on top; with 4 taken out 1 is before 3
    const s = new Scene(three, true)
      .a({ w: 'after', id: 4, v: 'T', row: 1 }, 1)
      .a(top(4), 1)
      .b(top(3));
    expect(order(s)).toBe('3412');
    s.a(cut(4), 1);
    expect(order(s)).toBe('132');
    expect(order(quiet(s))).toBe('132');
    expect(s.w.named.has(ORDER)).toBe(true);
  });

  it('a removal nobody saw: a value written around what a transaction took out takes none of it', () => {
    const s = (n: Val) =>
      new Scene({ a: { n, x: 0 } }).a(del('a.n'), 1).a(set('a', {}));
    for (const n of [{ k: 0 }, 0]) {
      const saved = quiet(s(n));
      expect(saved.docs()).toEqual(both({ a: {} }));
      // the user wrote an empty record, and after the abort it is not empty
      const back = quiet(s(n).abort(1));
      expect(back.docs()).toEqual(both({ a: { n } }));
      expect(asIfNever(back.w)).toBe('a removal nobody saw');
      expect(namedBy(back)).toEqual([]);
    }
  });

  it('an edit in what an aborted transaction had put there is gone once its own transaction writes over the place', () => {
    const archive = (id: Val): Write => ({ w: 'archive', id });
    const s = quiet(
      new Scene(three, true)
        .a(archive(3), 3)
        .a(archive(2), 1)
        .abort(3)
        .a(archive(1), 1),
    );
    // row 2 is in neither place, and nothing names it
    expect(s.docs()).toEqual(
      both({ rows: [row(3, 't3')], old: { 1: row(1, 't1') } }),
    );
    expect(namedBy(s)).toEqual([]);
    expect(asIfNever(s.w)).toBe(OWN_OVER);
  });

  it('a row is put back as the base had it last: a plain write in it since is kept', () => {
    const s = (last: Rules['last']) =>
      new Scene({ rows: [row(1, 't1', { u: 'u1' })] }, true, { ...RULES, last })
        .a(cell(1, 't', 'T'), 1)
        .a(cell(1, 'u', 'plain'))
        .pass('A', 'B')
        .b(cut(1));
    const kept = quiet(s('as-last'));
    expect(kept.docs()).toEqual(both({ rows: [row(1, 'T', { u: 'plain' })] }));
    expect(s('as-made').faults()).toEqual([PUT_BACK]);
  });
  it('an edit that equals the last row is sent all the same, and one the last row has no place for', () => {
    const same = new Scene({ rows: [row(1, 't1')] }, true)
      .a(cell(1, 't', 'x'), 1)
      .b(cell(1, 't', 'x'))
      .b(cut(1))
      .end(1)
      .act({ t: 'tick', at: 'A' });
    expect(same.sent()).toEqual([[['set', 'rows', [], [row(1, 'x')], 0, '']]]);
    const s = quiet(
      new Scene({ rows: [row(1, 't1', { s: { k: 0, l: 1 } })] }, true)
        .a({ w: 'in-row', id: 1, p: 's.k', v: 'x' }, 1)
        .b({ w: 'in-row', id: 1, p: 's', v: 'leaf' })
        .b(cell(1, 't', 'b'))
        .b(cut(1)),
    );
    expect(s.docs()).toEqual(
      both({ rows: [row(1, 'b', { s: { k: 'x', l: 1 } })] }),
    );
  });

  it('a saved edit whose row was gone is sent, and a later saved removal of the list takes it out', () => {
    const s = quiet(
      new Scene({ rows: [row(1, 't1')] }, true)
        .a(push(3, 'plain'))
        .a(cell(3, 'u', 'T2'), 2)
        .a(cell(1, 'u', 'plain'))
        .b(set('rows', []))
        .a(del('rows'), 1)
        .end(2, 1),
    );
    expect(s.docs()).toEqual(both({}));
    const kinds = s.w.at('A').sent.map(({ kind }) => kind);
    expect(kinds.slice(-2)).toEqual(['saved', 'saved']);
    expect(s.w.named.has(TAKEN_LATER)).toBe(true);
    expect(namedBy(s)).toEqual([]);
  });

  it('a row that the whole list of an older intent lacks is not put in it: the write in it is lost', () => {
    const s = quiet(
      new Scene({ rows: [row(1, 't1')] }, true)
        .a(del('rows'), 2)
        .a(set('rows', []), 3)
        .a(set('rows', [row(1, 'T2')]), 2)
        .a(cell(1, 'u', 'plain'))
        .abort(2),
    );
    expect(s.docs()).toEqual(both({ rows: [] }));
    expect(s.w.named.has(NOT_HELD)).toBe(true);
    expect(namedBy(s)).toEqual([]);
  });

  it('a row one transaction took out is put back by a saved write of another in it', () => {
    const s = quiet(
      new Scene({ rows: [row(1, 't1', { u: 'u1' })] }, true)
        .a(cut(1), 1)
        .a(push(1, 'T3'), 3)
        .a(cell(1, 't', 'T2'), 2)
        .end(1)
        .abort(3),
    );
    expect(s.docs()).toEqual(both({ rows: [row(1, 'T2', { u: 'u1' })] }));
    expect(s.w.named.has(ROW_BACK)).toBe(true);
  });

  it('two transactions at one new place, each written in by the other: what the first to end lacks is named', () => {
    const s = quiet(
      new Scene({ x: 0 })
        .a(set('r', 'T1'), 1)
        .a(set('r', { k: 'T2' }), 2)
        .a(set('r.k', 'T1!'), 1),
    );
    expect(s.w.named.has(EACH_OTHER)).toBe(true);
    expect(namedBy(s)).toEqual(['lost r/k']);
    expect(s.docs()).toEqual(both({ x: 0, r: { k: 'T2' } }));
  });
});

describe('every history of four acts out of fifteen, ended both ways, keeps the promises', () => {
  it('over one record', () => {
    const t = every(SMALL[0]);
    expect(faultsOf(t)).toEqual({});
    expect([
      t.histories,
      ...[LOST, DROPPED, UNMADE].map((name) => t.named.get(name) ?? 0),
    ]).toEqual([81_250, 15, 144, 138]);
  });
});

/** Each name a check excuses with: how often it may speak in ten thousand histories, and one that asks for it. */
const NAMED: readonly (readonly [
  string,
  number,
  'end' | 'abort' | 'mixed',
  Setup,
  readonly Act[],
])[] = [
  [
    "with no key the array's fold keeps one side whole",
    2093,
    'end',
    { keyed: false },
    [
      by('B', { w: 'first', id: 'n1', v: 'v1' }),
      by('A', { w: 'cut', id: '3' }),
    ],
  ],
  [
    ONE_KEY,
    1,
    'end',
    { keyed: true, start: { rows: [row('1', 'a', { m: 'r1' })] } },
    [
      by('A', { w: 'cell', id: '1', f: 'id', v: '5' }),
      by('B', { w: 'cell', id: '1', f: 't', v: 'b' }),
    ],
  ],
  [
    'known defect: two own writes of one array beside a peer',
    1359,
    'end',
    { keyed: true },
    [
      by('A', { w: 'bottom', id: '2' }, 1),
      by('A', { w: 'cell', id: '1', f: 't', v: 'v1' }),
      by('B', { w: 'bottom', id: '1' }),
    ],
  ],
  [
    'a held write is detached: its place is gone',
    376,
    'mixed',
    { keyed: false },
    [
      by('A', { w: 'set', p: 'r', v: { k: 'v1' } }, 2),
      by('A', { w: 'set', p: 'r.k', v: 'v2' }, 1),
    ],
  ],
  [
    ORDER,
    245,
    'end',
    { keyed: true },
    [
      by('A', { w: 'after', id: '4', v: 'T', row: '1' }, 1),
      by('A', { w: 'top', id: '4' }, 1),
      by('B', { w: 'top', id: '3' }),
      { t: 'tick', at: 'B' },
      { t: 'take', at: 'A', from: 'B' },
      by('A', { w: 'cut', id: '4' }, 1),
    ],
  ],
  [
    BUMPED,
    175,
    'end',
    { keyed: true },
    [
      by('A', { w: 'push', id: 'n0', v: 'v0' }, 2),
      by('B', { w: 'cell', id: '2', f: 'u', v: 'v1' }, undefined, {
        bump: true,
      }),
    ],
  ],
  [
    DROPPED,
    106,
    'mixed',
    { keyed: true },
    [
      by('A', { w: 'push', id: 'n1', v: 'v1' }, 1, { bump: true }),
      by('A', { w: 'cell-whole', id: 'n1', f: 'u', v: 'v2' }),
    ],
  ],
  [
    'never: an act that writes nothing without it',
    105,
    'mixed',
    { keyed: false },
    [
      by('A', { w: 'set', p: 'r', v: { k: 'v1' } }, 2),
      by('A', { w: 'set', p: 'r.k', v: 'v2' }, 1),
    ],
  ],
  [
    'beside another kind of value the fold keeps one side whole',
    101,
    'end',
    {
      keyed: true,
      start: {
        rows: [
          { id: '1', t: 't1', u: 'u1' },
          { id: '2', t: 't2', u: 'u2' },
        ],
      },
    },
    [
      by('A', { w: 'set', p: 'rows', v: 'v1' }, 2),
      by('B', { w: 'set', p: 'rows', v: [] }),
    ],
  ],
  [
    'a saved write is lost and named',
    75,
    'mixed',
    { keyed: false },
    [
      by('A', { w: 'set', p: 'r', v: { k: 'v1' } }, 2),
      by('A', { w: 'set', p: 'r.k', v: 'v2' }, 1),
    ],
  ],
  [
    MET,
    60,
    'end',
    { keyed: true },
    [
      by('B', { w: 'cell', id: '2', f: 't', v: 'v0' }, 12),
      by('A', { w: 'push', id: 'n1', v: 'v1' }, 2),
      by('B', { w: 'cell', id: '3', f: 'u', v: 'v2' }),
      take('A', 'B'),
      by('A', { w: 'cut', id: '3' }, 2),
    ],
  ],
  [
    HIDDEN,
    56,
    'end',
    { keyed: true },
    [
      by('B', { w: 'cell', id: '1', f: 'u', v: 'p' }, 11),
      by('B', { w: 'cut', id: '2' }),
      by('A', { w: 'cell', id: '2', f: 'u', v: 'p' }, 2),
      take('A', 'B'),
    ],
  ],
  [
    'never: a removal nobody saw',
    35,
    'mixed',
    { keyed: true },
    [
      by('A', { w: 'set', p: 'a', v: { b: 'v0' } }, 3),
      by('A', { w: 'set', p: 'a', v: { b: 'v1' } }),
    ],
  ],
  [
    'never: order',
    17,
    'mixed',
    { keyed: true },
    [by('B', { w: 'bottom', id: '2' }, 11), by('B', { w: 'top', id: '3' })],
  ],
  [
    'never: ' + COPIED,
    12,
    'mixed',
    { keyed: true },
    [
      by('A', { w: 'edit-and-cut', id: '2', v: 'v0', cut: '3' }, 2),
      by('A', { w: 'archive', id: '2' }),
    ],
  ],
  [
    'never: a write was lost and named',
    9,
    'mixed',
    { keyed: true },
    [
      by('A', { w: 'archive', id: '2' }, 2),
      by('A', { w: 'archive', id: '1' }, 1),
    ],
  ],
  [
    WITH_IT,
    8,
    'mixed',
    { keyed: true },
    [
      by('A', { w: 'first', id: 'n0', v: 'v0' }, 1),
      by('A', { w: 'cell', id: 'n0', f: 't', v: 'v1' }, 2),
      over('end', 2),
    ],
  ],
  [
    RETURNS,
    8,
    'end',
    { keyed: false },
    [
      by('A', { w: 'set', p: 'a.b', v: 'v1' }, 1),
      by('B', { w: 'set', p: 'a', v: 'v2' }),
      by('B', { w: 'set', p: 'a', v: { b: 'v3' } }),
      take('A', 'B'),
      by('A', { w: 'set', p: 'a', v: { b: 'v7' } }),
    ],
  ],
  [
    NOT_TOLD,
    7,
    'mixed',
    { keyed: false },
    [
      by('A', { w: 'after', id: 'n0', v: 'v0', row: '2' }, 2),
      by('A', { w: 'cut', id: 'n0' }, 1),
    ],
  ],
  [
    BESIDE,
    7,
    'end',
    { keyed: true },
    [
      by('B', { w: 'set', p: 'x', v: 'p' }, 11),
      by('A', { w: 'set', p: 'x', v: 'p' }),
      by('A', { w: 'cut', id: '3' }, 2),
      take('B', 'A'),
      by('B', { w: 'set', p: 'x', v: 'q' }, 11),
    ],
  ],
  [
    'never: a record or a list written was on the screen already, by the transaction',
    6,
    'mixed',
    {
      keyed: true,
      start: {
        rows: [
          { id: '1', t: 't1', u: 'u1' },
          { id: '2', t: 't2', u: 'u2' },
        ],
      },
    },
    [
      by('A', { w: 'set', p: 'rows', v: { k: 'v0' } }),
      by('A', { w: 'set', p: 'rows', v: [] }, 2),
      by('A', { w: 'set', p: 'rows', v: [{ id: '1', t: 'v2' }] }, 1),
    ],
  ],
  [
    UNMADE,
    5,
    'end',
    { keyed: false },
    [
      by('A', { w: 'delete', p: 'a' }, 3),
      by('A', { w: 'set', p: 'a', v: { b: 'v3' } }, 2),
      by('A', { w: 'set', p: 'a', v: { b: 'v7' } }),
    ],
  ],
  [
    THROUGH,
    5,
    'end',
    { keyed: true },
    [
      by('A', { w: 'cell', id: '3', f: 't', v: 'v0' }, 1),
      by('B', { w: 'cell', id: '3', f: 't', v: 'v1' }),
      by('B', { w: 'cell', id: '2', f: 'u', v: 'v2' }),
      take('A', 'B'),
      by('A', { w: 'cut', id: '3' }),
    ],
  ],
  [
    'beside a write at the same place in a row the fold keeps one of the two',
    5,
    'end',
    {
      keyed: true,
      start: {
        rows: [
          { id: '1', t: 't1', s: { k: 'k0', j: 'j0' } },
          { id: '2', t: 't2' },
        ],
      },
    },
    [
      by('B', { w: 'in-row', id: '1', p: 's', v: {} }),
      by('A', { w: 'in-row', id: '1', p: 's', v: 'v3' }, 3),
    ],
  ],
  [
    NOT_THERE,
    5,
    'end',
    { keyed: false },
    [
      by('A', { w: 'cell', id: '1', f: 't', v: 'v0' }, 1, { now: true }),
      by('B', { w: 'top', id: '2' }, undefined, { now: true }),
      by('B', { w: 'cell', id: '1', f: 'u', v: 'v2' }, undefined, {
        now: true,
      }),
      by('B', { w: 'first', id: 'n3', v: 'v3' }),
      take('A', 'B', true),
    ],
  ],
  [
    'never: a record put in on both sides is one value',
    5,
    'mixed',
    { keyed: true },
    [
      by('B', { w: 'archive', id: '2' }),
      by('B', { w: 'archive', id: '3' }),
      by('A', { w: 'archive', id: '2' }, 1),
      by('A', { w: 'archive', id: '1' }, 2),
    ],
  ],
  [
    "never: today's fold of an array",
    5,
    'mixed',
    { keyed: true },
    [
      by('A', { w: 'bottom', id: '2' }, 2),
      by('B', { w: 'cell', id: '1', f: 't', v: 'v3' }),
      by('A', { w: 'bottom', id: '1' }, 1),
      by('A', { w: 'first', id: 'n6', v: 'v6' }, 1),
      by('A', { w: 'top', id: '2' }),
    ],
  ],
  [
    'the same defect over three replicas: a write made on another, beside a third',
    4,
    'end',
    { keyed: true, peers: 3 },
    [
      by('C', { w: 'cell', id: '1', f: 't', v: 'v1' }),
      by('B', { w: 'cell', id: '1', f: 'u', v: 'v2' }, undefined, {
        now: true,
      }),
      hydrate('A', 'B'),
      by('A', { w: 'bottom', id: '1' }, 1, { now: true }),
    ],
  ],
  [
    COVERED,
    4,
    'mixed',
    { keyed: true },
    [
      by('B', { w: 'first', id: 'n2', v: 'v2' }, 11),
      by('B', { w: 'cell', id: 'n2', f: 't', v: 'v3' }),
      by('B', { w: 'cell', id: 'n2', f: 't', v: 'v4' }, 11),
    ],
  ],
  [
    EACH_OTHER,
    4,
    'end',
    { keyed: true },
    [
      by('A', { w: 'after', id: 'n1', v: 'v1', row: '2' }, 2),
      by('A', { w: 'archive', id: 'n1' }, 1),
      by('A', { w: 'archive', id: '1' }, 2),
    ],
  ],
  [
    'a plain write is lost and named',
    4,
    'mixed',
    { keyed: true },
    [
      by('A', { w: 'archive', id: '3' }, 3),
      by('A', { w: 'archive', id: '2' }, 2),
      by('A', { w: 'set', p: 'old.2', v: { t: 'v7' } }),
    ],
  ],
  [
    'never: a removal of what the transaction had put there',
    4,
    'mixed',
    { keyed: true },
    [
      by('A', { w: 'archive', id: '1' }, 2),
      by('A', { w: 'set', p: 'old', v: {} }),
    ],
  ],
  [
    WAITED,
    4,
    'end',
    { keyed: false },
    [
      by('A', { w: 'set', p: 'a.b', v: 'v1' }, 1),
      by('B', { w: 'set', p: 'a', v: 'v2' }),
      by('B', { w: 'set', p: 'a', v: { b: 'v3' } }),
      take('A', 'B'),
      by('A', { w: 'set', p: 'a', v: { b: 'v7' } }),
    ],
  ],
  [
    SINCE,
    5,
    'end',
    { keyed: false },
    [
      by('A', { w: 'set', p: 'a.n', v: 'v1' }, 2),
      by('B', { w: 'delete', p: 'a' }),
      by('A', { w: 'set', p: 'a.n', v: 'v4' }),
      by('B', { w: 'set', p: 'x', v: 'v5' }),
      take('A', 'B'),
    ],
  ],
  [
    'never: a value put where the transaction had taken one out is put in whole',
    4,
    'mixed',
    {
      keyed: false,
      start: {
        a: { n: { q: { z: 'z0', y: 'y0' }, k: 'k0', j: 'j0' }, x: 'x0' },
      },
    },
    [
      by('A', { w: 'delete', p: 'a.n' }, 2),
      by('A', { w: 'delete', p: 'a' }, 1),
      by('A', { w: 'set', p: 'a', v: { x: 'v6' } }, 1),
      by('A', { w: 'set', p: 'a.n', v: {} }, 2),
      by('A', { w: 'set', p: 'a', v: { n: { q: { z: 'v8' } } } }, 1),
      by('B', { w: 'set', p: 'a.n.k', v: 'v9' }),
    ],
  ],
  [
    'never: ' + FIELDS,
    4,
    'mixed',
    { keyed: false },
    [
      by('B', { w: 'set', p: 'a.c', v: 'v2' }, undefined, { now: true }),
      by('A', { w: 'set', p: 'a', v: { b: 'v3' } }, undefined, { now: true }),
      by('A', { w: 'delete', p: 'a' }, 2, { now: true }),
      by('A', { w: 'set', p: 'a', v: { b: 'v6' } }, 1, { now: true }),
      by('A', { w: 'set', p: 'a.b', v: 'v7' }, undefined, { now: true }),
      take('B', 'A', true),
      take('A', 'B', true),
    ],
  ],
  [
    OVER_NAMED,
    3,
    'end',
    { keyed: true },
    [
      by('A', { w: 'push', id: 'n0', v: 'v0' }, 1),
      by('A', { w: 'edit-and-cut', id: 'n0', v: 'v1', cut: '1' }, 2),
      over('end', 2),
      by('A', { w: 'archive', id: 'n0' }, 1),
    ],
  ],
  [
    NOT_HELD,
    3,
    'end',
    { keyed: true, start: { rows: [{ id: 1, t: 't1' }] }, peers: 2 },
    [
      by('A', { w: 'delete', p: 'rows' }, 2),
      by('A', { w: 'set', p: 'rows', v: [] }, 3),
      by('A', { w: 'set', p: 'rows', v: [{ id: 1, t: 'T2' }] }, 2),
      by('A', { w: 'cell', id: 1, f: 'u', v: 'plain' }),
      over('abort', 2),
      over('end', 3),
    ],
  ],
  [
    "never: a peer's write its author did not see",
    3,
    'mixed',
    { keyed: true },
    [
      by('B', { w: 'set', p: 'a.b', v: 'v0' }, undefined, {
        bump: true,
        now: true,
      }),
      by('A', { w: 'set', p: 'a.b', v: 'v1' }, 1),
      take('A', 'B', true),
      by('A', { w: 'set', p: 'a.b', v: 'v4' }, 2),
    ],
  ],
  [
    ROW_BACK,
    3,
    'end',
    { keyed: true, start: { rows: [{ id: 1, t: 't1', u: 'u1' }] }, peers: 2 },
    [
      by('A', { w: 'cut', id: 1 }, 1),
      by('A', { w: 'push', id: 1, v: 'T3' }, 3),
      by('A', { w: 'cell', id: 1, f: 't', v: 'T2' }, 2),
      over('end', 1),
      over('abort', 3),
      over('end', 2),
    ],
  ],
  [
    'never: ' + OWN_OVER,
    3,
    'end',
    { keyed: true },
    [
      by('A', { w: 'archive', id: '2' }, 1),
      by('A', { w: 'archive', id: '3' }, 2),
      over('abort', 1),
      by('A', { w: 'archive', id: '1' }, 2),
    ],
  ],
  [
    STAYED,
    40,
    'end',
    { keyed: true },
    [
      by('A', { w: 'cut', id: '3' }, 1),
      by('B', { w: 'cell', id: '3', f: 't', v: 'v0' }),
      { t: 'tick', at: 'B' },
      take('A', 'B'),
      over('end', 1),
    ],
  ],
  [
    TAKEN_LATER,
    3,
    'end',
    { keyed: true, start: { rows: [{ id: 1, t: 't1' }] }, peers: 2 },
    [
      by('A', { w: 'push', id: 3, v: 'plain' }),
      by('A', { w: 'cell', id: 3, f: 'u', v: 'T2' }, 2),
      by('A', { w: 'cell', id: 1, f: 'u', v: 'plain' }),
      by('B', { w: 'set', p: 'rows', v: [] }),
      { t: 'tick', at: 'B' },
      take('A', 'B'),
      by('A', { w: 'delete', p: 'rows' }, 1),
      over('end', 2),
      over('end', 1),
    ],
  ],
  [
    TWICE,
    3,
    'end',
    { keyed: false },
    [
      by('A', { w: 'delete', p: 'a' }),
      by('A', { w: 'set', p: 'a', v: { b: 'v4' } }, 2),
      by('A', { w: 'set', p: 'a.c', v: 'v5' }, 1),
      by('A', { w: 'set', p: 'a', v: { b: 'v6' } }),
    ],
  ],
  [
    'never: a list written whole is another one without it',
    20,
    'abort',
    { keyed: true },
    [
      by('A', { w: 'cut', id: '1' }, 1),
      by(
        'A',
        all((rows) => rows.map((r) => ({ ...r, u: 'v' }))),
      ),
    ],
  ],
];
const ofNever = (name: string) =>
  name.replace('after an abort, not as if it never ran: ', 'never: ');

describe('what a check excuses, it excuses by a name', () => {
  for (const [name, , how, setup, acts] of NAMED)
    it(name, () => {
      const w = played(acts, setup, RULES, how);
      expect([...w.faults]).toEqual([]);
      expect([...w.named.keys(), `never: ${asIfNever(w)}`]).toContain(name);
    });
});

describe('random histories keep the promises', () => {
  it('with the rules, and no name speaks more often than it may', () => {
    const named = new Map<string, number>();
    let histories = 0;
    for (const k of [...KINDS, ...MORE, ...DEEPER, ...EXTRA])
      for (const how of HOWS) {
        const t = sweep({ ...k, how }, 300, RULES, 11);
        expect([k.name, how, faultsOf(t)]).toEqual([k.name, how, {}]);
        histories += t.histories;
        for (const [name, n] of t.named)
          named.set(ofNever(name), (named.get(ofNever(name)) ?? 0) + n);
      }
    const may = new Map(NAMED.map(([name, most]) => [name, most]));
    const often = [...named].filter(
      ([name, n]) => (n / histories) * 1e4 > (may.get(name) ?? 0),
    );
    expect(often).toEqual([]);
  });

  it('with no key a whole set that edits and takes out leaks nothing, but where changed rows are not paired by what they share', () => {
    const k: Kinds = {
      name: 'edits and takes out',
      setup: { keyed: false },
      writes: ['cell', 'cell', 'push', 'after', 'edit-and-cut'],
      how: 'mixed',
    };
    expect(faultsOf(sweep(k, 1000))).toEqual({});
    expect([
      ...sweep(k, 400, { ...RULES, gap: 'place' }).faults.keys(),
    ]).toContain('P1 an unsaved value is sent');
  });
});

// ── each rule off, and the plants: a named check speaks ─────────────────────

type Look = {
  readonly at: string;
  readonly run: (rules: Rules, enough?: Enough, first?: number) => Tally;
};
const one: Look = {
  at: SMALL[0].name,
  run: (rules, enough, first) => every(SMALL[0], rules, enough, first),
};
const again: Look = {
  at: SMALL[3].name,
  run: (rules, enough, first) => every(SMALL[3], rules, enough, first),
};
const elsewhere: Look = {
  at: SMALL[4].name,
  run: (rules, enough, first) => every(SMALL[4], rules, enough, first),
};
const leafed: Look = {
  at: SMALL[5].name,
  run: (rules, enough, first) => every(SMALL[5], rules, enough, first),
};
const rows: Look = {
  at: SMALL[1].name,
  run: (rules, enough, first) => every(SMALL[1], rules, enough, first),
};
/** Every short history over one record of the acts given: too rare for the random ones. */
const few = (at: string, size: number, acts: readonly Act[]): Look => ({
  at,
  run: (rules, enough, first) =>
    every(
      {
        name: at,
        setup: { keyed: false, start: { a: { b: 'b0' } } },
        size,
        acts: acts.map((a) => (i: number): Act => {
          if (a.t !== 'write' || a.w.w !== 'set' || a.w.v !== '') return a;
          const v = `v${i}`;
          return { ...a, w: { ...a.w, v: a.w.p === 'a' ? { b: v } : v } };
        }),
      },
      rules,
      enough,
      first,
    ),
});
const onRecord = (at: Who, txn?: number): Act[] =>
  [set('a.b', ''), set('a', ''), { w: 'delete', p: 'a' } as const].map((w) => ({
    t: 'write',
    at,
    w,
    txn,
  }));
const alone = few('one transaction beside a peer', 5, [
  ...onRecord('A', 1),
  onRecord('B')[2],
  { t: 'tick', at: 'B' },
  { t: 'take', at: 'A', from: 'B' },
]);
const inOrder = few('three transactions on one record, every history', 4, [
  ...onRecord('A', 1),
  ...onRecord('A', 2),
  ...onRecord('A', 3),
]);
/** One transaction takes the record out, another puts one there and aborts, a third writes in it. */
const belowIt = (at: string, out: Write): Look =>
  few(at, 5, [
    { t: 'write', at: 'A', w: out, txn: 2 },
    onRecord('A', 1)[1],
    onRecord('A', 3)[0],
    { t: 'abort', at: 'A', txn: 1 },
    { t: 'end', at: 'A', txn: 3 },
  ]);
/** One transaction sets the record anew, another puts one in it; then every history of four acts. */
const onTheWay = (at: string, value: Rec): Look => ({
  at,
  run: (rules) => {
    const out = tally();
    const start: Rec = { a: { n: { k: 'k0', j: 'j0' }, m: 0 } };
    const by = (w: Write, txn?: number): Act => ({
      t: 'write',
      at: 'A',
      w,
      txn,
    });
    const acts: readonly ((v: string) => Act)[] = [
      (v) => by(set('a.n.k', v)),
      (v) => by(set('a.n.k', v), 3),
      (v) => ({ t: 'write', at: 'B', w: set('a.n.j', v) }),
      () => ({ t: 'take', at: 'A', from: 'B' }),
      () => ({ t: 'abort', at: 'A', txn: 1 }),
      () => ({ t: 'end', at: 'A', txn: 3 }),
      () => ({ t: 'end', at: 'A', txn: 2 }),
    ];
    const walk = (h: readonly Act[]): void => {
      if (h.length < 7) {
        for (const make of acts) walk([...h, make(`v${h.length}`)]);
        return;
      }
      for (const how of ['end', 'abort'] as const)
        add(out, h, { setup: { keyed: false, start }, how }, rules);
    };
    walk([
      by({ w: 'delete', p: 'a' }, 2),
      by(set('a', value), 2),
      by(set('a', { ...value, n: { k: 'v' } }), 1),
    ]);
    return out;
  },
});
/** A plain write waits for what one intent gives; then every history of three acts. */
const emptied: Look = {
  at: 'a plain write that waits for one row',
  run: (rules) => {
    const out = tally();
    const by = (w: Write, txn?: number): Act => ({
      t: 'write',
      at: 'A',
      w,
      txn,
    });
    const acts: readonly ((v: string) => Act)[] = [
      () => by({ w: 'cut', id: '1' }),
      () => by({ w: 'cut', id: '1' }, 2),
      () => by({ w: 'cut', id: '9' }),
      (v) => by({ w: 'cell', id: '9', f: 't', v }, 2),
      (v) => by({ w: 'push', id: '8', v }, 2),
      (v) => by({ w: 'push', id: '1', v }, 3),
      () => ({ t: 'end', at: 'A', txn: 2 }),
      () => ({ t: 'abort', at: 'A', txn: 2 }),
    ];
    const one = (v: string, ...ids: string[]) =>
      set(
        'rows',
        ids.map((id) => ({ id, t: v })),
      );
    const walk = (h: readonly Act[]): void => {
      if (h.length < 6) {
        for (const make of acts) walk([...h, make(`v${h.length}`)]);
        return;
      }
      for (const how of ['end', 'abort'] as const)
        add(out, h, { setup: { keyed: true, start: TWO_ROWS }, how }, rules);
    };
    walk([
      by(set('rows', [])),
      by(one('T', '1'), 2),
      by(one('plain', '1', '9')),
    ]);
    return out;
  },
};
const some = (name: string, how: Kinds['how']): Look => {
  const k = [...KINDS, ...MORE].find((x) => x.name === name) as Kinds;
  return {
    at: `${name}, ${how}`,
    run: (rules, enough, first) =>
      sweep({ ...k, how }, 2000, rules, 1, enough, first),
  };
};

/** What is off, where it is looked for, and what then speaks. */
const OFF: readonly (readonly [
  string,
  Partial<Rules>,
  Look,
  readonly string[],
])[] = [
  [
    'rule 1: a good end cites the latest',
    { conditions: 'end' },
    some('keyed rows', 'end'),
    ['P4 cites a write its author did not see'],
  ],
  [
    'rule 1: a plain write cites the latest',
    { hidden: 'cited' },
    some('scopes on few places', 'end'),
    ['P3 cites a write its author did not see'],
  ],
  [
    'rule 2: the base is shown without the intents',
    { shows: 'base' },
    some('records', 'end'),
    ['P5 a held write is not shown'],
  ],
  [
    'rule 3: a receive is deaf while an intent is there',
    { lands: 'never' },
    some('records', 'end'),
    ['P8 two replicas differ'],
  ],
  [
    "rule 3: a peer's write lands and the projection stays stale",
    { lands: 'unshown' },
    some('keyed rows', 'end'),
    [
      'P8 the document is not what the registers hold',
      'P5 the document differs from the base with no intent there',
    ],
  ],
  [
    'rule 4: a plain write publishes the projection',
    { plain: 'document' },
    some('keyed rows', 'end'),
    [
      'P1 an unsaved value is sent',
      'P3 carries a change its author did not make',
    ],
  ],
  [
    'rule 4: a plain write is a three-way merge by value, no key',
    { plain: 'merge' },
    some('rows with no key', 'end'),
    [
      'P1 an unsaved value is sent',
      'P3 carries a change its author did not make',
    ],
  ],
  [
    'rule 4: a plain write is a three-way merge by value, a key, split',
    { plain: 'merge', parts: 'split' },
    some('rows carried and copied', 'end'),
    ['P1 an unsaved value is sent', "P3 lacks its author's change"],
  ],
  [
    'rule 5: an intent under a plain write stays',
    { under: 'kept' },
    some('records', 'end'),
    ['P2 a published value is lost to an older write of its author'],
  ],
  [
    'rule 5: an intent above a plain write does not take it in',
    { above: 'left' },
    one,
    ['P2 a published value is lost to an older write of its author'],
  ],
  [
    'rule 5: a plain write inside what an intent provides is dropped',
    { riders: 'dropped' },
    some('records', 'end'),
    ['P2 a plain write is neither sent nor named'],
  ],
  [
    'rule 6: a good end goes out in two halves',
    { end: 'halves' },
    some('keyed rows', 'end'),
    ['P6 one transaction in two envelopes'],
  ],
  [
    'rule 6: changes of one register go under the latest view',
    { join: 'latest' },
    some('keyed rows', 'end'),
    ['P4 cites a write its author did not see'],
  ],
  [
    'rule 7: a later saved change leaves the older intents',
    { later: 'beside' },
    some('records', 'end'),
    ['P6 a saved value is lost to an older write of its author'],
  ],
  [
    'rule 7: an older intent above a later saved change does not take it in',
    { inner: 'left' },
    one,
    ['P6 a saved value is lost to an older write of its author'],
  ],
  [
    'rules 5 and 7: a row put in under a key is not at that key',
    { keyed: 'shown' },
    again,
    [
      'P2 a published value is lost to an older write of its author',
      'P6 a saved value is lost to an older write of its author',
    ],
  ],
  [
    'rules 5 and 7: an intent the author did not see is ended',
    { unseen: 'ended' },
    elsewhere,
    ['P6 a saved write is neither sent nor named'],
  ],
  [
    'rule 5: a removal above a later write stands',
    { removal: 'stands' },
    one,
    ['P2 a published value is lost to an older write of its author'],
  ],
  [
    'rules 5 and 7: a value above a later write keeps its leaf on the way to it',
    { deep: 'left' },
    onTheWay('a write below a leaf in a value', { n: 5 }),
    [
      'P2 a published value is lost, nobody wrote there',
      'P6 a saved value is lost, nobody wrote there',
    ],
  ],
  [
    'rules 5 and 7: a value above a later write keeps its gap on the way to it',
    { deep: 'left' },
    onTheWay('a write below a gap in a value', { x: 1 }),
    [
      'P2 a published value is lost, nobody wrote there',
      'P6 a saved value is lost, nobody wrote there',
    ],
  ],
  [
    'rule 7: a removal above a later saved write stands',
    { removal: 'stands' },
    belowIt('a saved write below a removal', { w: 'delete', p: 'a' }),
    ['P6 a saved value is lost to an older write of its author'],
  ],
  [
    'rule 5: a plain write is split',
    { parts: 'split' },
    elsewhere,
    [
      'P3 a plain write is sent in part',
      'P3 a plain write is in two envelopes',
      'P2 a published value is lost, nobody wrote there',
      NEVER,
    ],
  ],
  [
    'rule 5: a plain write goes out whole now',
    { parts: 'whole-now' },
    elsewhere,
    [CONTAINER, 'P2 a published value is lost, nobody wrote there'],
  ],
  [
    'rule 6: a saved edit in a keyed row that is gone is dropped',
    { gone: 'dropped' },
    rows,
    [NOT_LEFT],
  ],
  [
    'rule 6: a saved write in what an open transaction added is lost',
    { inside: 'lost' },
    rows,
    [NOT_KEPT],
  ],
  [
    'rule 7: an older intent of the same transaction waits where it is detached',
    { within: 'waits' },
    alone,
    ['P6 a saved write is neither sent nor named'],
  ],
  [
    'rule 6: a change does not count what the replica itself published since as seen',
    { ownSent: 'as-made' },
    inOrder,
    ['P6 a saved value is lost to an older write of its author'],
  ],
  [
    'rule 8: a plain write dropped with a transaction is not named',
    { undone: 'unsaid' },
    some('records', 'mixed'),
    [UNSAID],
  ],
  [
    'rule 9: a leaf over a record is no removal',
    { leaf: 'value' },
    leafed,
    ['P2 a published value is lost to an older write of its author'],
  ],
  [
    'rule 9: a leaf over a record is no removal, and a later saved write is below it',
    { leaf: 'value' },
    belowIt('a saved write below a leaf', set('a', 5)),
    ['P6 a saved value is lost to an older write of its author'],
  ],
  [
    'rule 8: an abort sends what it takes back',
    { abort: 'sends' },
    some('records', 'mixed'),
    ['P2 an abort sends', 'P2 an aborted write is sent'],
  ],
  [
    'rule 9: a whole value is taken as written',
    { whole: 'as-written' },
    some('keyed rows', 'end'),
    [
      'P1 an unsaved value is sent',
      'P3 carries a change its author did not make',
    ],
  ],
  [
    'rule 10: rows by index',
    { address: 'index' },
    some('keyed rows', 'end'),
    ['P5 a held write is not shown', "P3 lacks its author's change"],
  ],
  [
    'rule 10: a row with no key is its slot',
    { rows: 'slot' },
    some('rows with no key', 'end'),
    [
      'P3 carries a change its author did not make',
      'P6 a saved write is neither sent nor named',
    ],
  ],
  [
    'rule 11: a hydrate drops the intents',
    { hydrate: 'drops' },
    some('hydrate, bump and scopes', 'end'),
    ['P6 a saved write is neither sent nor named'],
  ],
  [
    'rule 11: a destroy drops what is owed',
    { destroy: 'drops' },
    some('destroy', 'end'),
    ['P6 a saved write is neither sent nor named'],
  ],
  [
    "rule 11: a scope's bump and frontier are ignored",
    { scopes: 'ignored' },
    some('scopes on few places', 'end'),
    ['P4 a bump is not sent'],
  ],
  [
    'rule 11: `holding` stays true once nothing is held',
    { told: 'holding-stuck' },
    some('keyed rows', 'end'),
    [STUCK],
  ],
  [
    'rule 11: `holding` comes late',
    { told: 'holding-late' },
    some('keyed rows', 'end'),
    [UNREAD],
  ],
  [
    'rule 11: `behind` stays true once nothing is owed',
    { told: 'behind-stuck' },
    some('keyed rows', 'end'),
    [STUCK, 'P8 something is still owed'],
  ],
  [
    'rule 11: `behind` comes late',
    { told: 'behind-late' },
    some('keyed rows', 'end'),
    [UNREAD],
  ],
  [
    'rule 5: a plain write waits for a transaction that holds nothing',
    { emptied: 'waits' },
    emptied,
    [UNREAD],
  ],
  [
    'rule 12: the hold is always on',
    { active: 'always' },
    some('no transaction', 'end'),
    ['P7 with no transaction, not what is sent today'],
  ],
];

/** Where in its histories a look starts, when what speaks comes late. */
const LATE_ONES: Readonly<Record<string, number>> = {
  'rule 1: a plain write cites the latest': 1330,
  'rule 5: an intent above a plain write does not take it in': 881,
  'rule 7: an older intent above a later saved change does not take it in': 14009,
  'rules 5 and 7: an intent the author did not see is ended': 8443,
  'rule 5: a removal above a later write stands': 27567,
  'rules 5 and 7: a value above a later write keeps its leaf on the way to it': 4742,
  'rules 5 and 7: a value above a later write keeps its gap on the way to it': 4742,
  'rule 5: a plain write goes out whole now': 11502,
  'rule 6: a saved edit in a keyed row that is gone is dropped': 4313,
  'rule 6: a saved write in what an open transaction added is lost': 15211,
  'rule 7: an older intent of the same transaction waits where it is detached': 1515,
  'rule 9: a leaf over a record is no removal': 15446,
  'rule 5: a plain write waits for a transaction that holds nothing': 964,
};

describe('a rule off, or a plant, turns a named check red', () => {
  for (const [name, over, look, speaks] of OFF)
    it(name, () => {
      const first = LATE_ONES[name];
      // up to the first history by which all of them have spoken
      const off = look.run(
        { ...RULES, ...over },
        (t) => speaks.every((f) => t.faults.has(f)),
        first,
      );
      for (const f of speaks) expect([...off.faults.keys()]).toContain(f);
      const on = look.run(RULES, (t) => t.histories >= off.histories, first);
      expect(faultsOf(on)).toEqual({});
    });
});

describe('directed: keys, frontiers and moves of an outside review', () => {
  const old = { rows: [row(1, 'old')] };
  const two = { rows: [row(1, 'old'), row(2, 'two')] };
  const rename = (id: Val, to: Val): Write =>
    all((rs) => rs.map((r) => (r['id'] === id ? { ...r, id: to } : r)));
  const off = (over: Partial<Rules>): Rules => ({ ...RULES, ...over });
  const next = (s: Scene) => JSON.stringify(s.sent());

  it('a row put in under a key an open rename has freed waits with it, and nothing is sent early', () => {
    const run = (rules = RULES) =>
      new Scene(old, true, rules)
        .a(cell(1, 't', 'SECRET'), 1)
        .a(cell(1, 'id', 5))
        .a({ w: 'push', id: 1, v: 'new' })
        .pass('A', 'B');
    const gone = run().abort(1).deliver();
    expect(gone.docs()).toEqual(both(old));
    expect(gone.sent()).toEqual([]);
    expect(gone.w.at('A').dropped).toHaveLength(2);
    const kept = run().end(1).deliver();
    expect(kept.docs()).toEqual(
      both({ rows: [row(5, 'SECRET'), row(1, 'new')] }),
    );
    expect([gone.faults(), kept.faults()]).toEqual([[], []]);
    const early = run(off({ behindRename: 'alone' }));
    expect(next(early.abort(1).deliver())).toContain('new');
  });

  it('a write at the old name of a renamed value waits with the rename, and falls with it', () => {
    const run = (rules = RULES) =>
      new Scene({ a: { b: 'b0' } }, false, rules)
        .a(set('a.b', 'SECRET'), 1)
        .a({ w: 'rename', p: 'a.b', to: 'c' })
        .a(set('a.b', 'new'));
    const gone = run().abort(1).deliver();
    expect(gone.docs()).toEqual(both({ a: { b: 'b0' } }));
    expect(gone.w.at('A').dropped).toHaveLength(2);
    const kept = run().end(1).deliver();
    expect(kept.docs()).toEqual(both({ a: { c: 'SECRET', b: 'new' } }));
    expect([gone.sent(), gone.faults(), kept.faults()]).toEqual([[], [], []]);
    const early = run(off({ behindRename: 'alone' }))
      .abort(1)
      .deliver();
    expect(early.docs()).not.toEqual(both({ a: { b: 'b0' } }));
  });

  it('a row given another key by the list is that row: it rides, and is dropped at an abort', () => {
    const run = (rules = RULES) =>
      new Scene(two, true, rules).a(cell(1, 't', 'SECRET'), 1).a(rename(1, 5));
    const gone = run().abort(1).deliver();
    expect([gone.docs(), gone.sent()]).toEqual([both(two), []]);
    expect(gone.w.at('A').dropped).toHaveLength(1);
    const kept = run().end(1).deliver();
    expect(kept.docs()).toEqual(
      both({ rows: [row(5, 'SECRET'), row(2, 'two')] }),
    );
    expect([gone.faults(), kept.faults()]).toEqual([[], []]);
    const copy = run(off({ carried: 'copy' }))
      .abort(1)
      .deliver();
    expect(copy.faults()).toContain('P1 an unsaved value is sent');
  });

  it('a field given another name by its record is that value; in another record it is a copy', () => {
    const run = (rules = RULES) =>
      new Scene({ a: { b: 'b0' }, r: {} }, false, rules).a(
        set('a.b', 'SECRET'),
        1,
      );
    const w: Write = { w: 'rename', p: 'a.b', to: 'c' };
    const gone = run().a(w).abort(1).deliver();
    expect([gone.sent(), gone.faults()]).toEqual([[], []]);
    const copy = run(off({ carried: 'copy' }))
      .a(w)
      .abort(1)
      .deliver();
    expect(copy.faults()).toContain('P1 an unsaved value is sent');
    const elsewhere = run().a(set('r.k', 'SECRET')).abort(1).deliver();
    expect(elsewhere.docs()).toEqual(
      both({ a: { b: 'b0' }, r: { k: 'SECRET' } }),
    );
    expect(elsewhere.faults()).toEqual([]);
  });

  it('a plain write brings its row back, whatever else the transaction wrote', () => {
    const both1 = all((rs) =>
      rs.map((r) =>
        r['id'] === 1 ? { ...r, t: 'editONE' } : { ...r, n: { k: 1 } },
      ),
    );
    const others: readonly (Write | undefined)[] = [
      undefined,
      { w: 'in-row', id: 3, p: 'n.k', v: 2 },
      cell(3, 't', 'T2'),
      { w: 'push', id: 4, v: 'four' },
      set('x', 'x1'),
    ];
    const run = (more: Write | undefined, rules = RULES) => {
      const s = new Scene({ x: 'x0', ...old }, true, rules);
      s.a({ w: 'push', id: 3, v: 'T' }, 1).a(both1);
      if (more) s.a(more, 1);
      return s.b({ w: 'cut', id: 1 }).end(1).deliver();
    };
    for (const more of others) {
      const s = run(more);
      const rows = s.docs().map((d) => (d['rows'] as readonly Rec[])[0]);
      expect([rows, s.lost(), s.faults()]).toEqual([
        [row(1, 'editONE'), row(1, 'editONE')],
        0,
        [],
      ]);
    }
    expect(run(undefined, off({ riderRow: 'dropped' })).faults()).toContain(
      ROW_GONE,
    );
  });

  it('a key a transaction writes is free at once: the old row and a new one both stand', () => {
    for (const txn of [1, undefined]) {
      const run = (rules = RULES) =>
        new Scene(old, true, rules)
          .a(cell(1, 'id', 5), 1)
          .a({ w: 'push', id: 1, v: 'new' }, txn);
      const s = run().end(1).deliver();
      expect(s.docs()).toEqual(both({ rows: [row(5, 'old'), row(1, 'new')] }));
      expect(s.faults()).toEqual([]);
      const gone = run().abort(1).deliver();
      expect([gone.docs(), gone.sent()]).toEqual([both(old), []]);
    }
    const alone = new Scene(old, true, off({ behindRename: 'alone' }))
      .a(cell(1, 'id', 5), 1)
      .a({ w: 'push', id: 1, v: 'new' })
      .abort(1)
      .deliver();
    expect(alone.docs()).toEqual(both({ rows: [row(1, 'new')] }));
  });

  it('a row given a key that is there already waits too: after a good end the key is there twice', () => {
    const start = {
      rows: [row(1, 'old', { m: 'r1' }), row(2, 'two', { m: 'r2' })],
    };
    const run = (rules = RULES) =>
      new Scene(start, true, rules)
        .a(cell(1, 't', 'draft'), 1)
        .a(cell(1, 'id', 2));
    const gone = run().abort(1).deliver();
    expect([gone.docs(), gone.sent()]).toEqual([both(start), []]);
    expect(gone.w.at('A').dropped).toHaveLength(1);
    const kept = run().end(1).deliver();
    expect(kept.docs()).toEqual(
      both({ rows: [row(2, 'draft', { m: 'r1' }), start.rows[1]] }),
    );
    expect([gone.faults(), kept.faults()]).toEqual([[], []]);
    const alone = run(off({ renamer: 'alone', behindRename: 'alone' }));
    expect(alone.sent()).not.toEqual([]);
  });

  const marked = (...ids: number[]) => ({
    rows: ids.map((i) => row(i, `t${i}`, { m: `r${i}` })),
  });
  const put = (id: number, m: string): Write => ({
    w: 'push',
    id,
    v: `v-${m}`,
    m,
  });
  const has = (id: number, m: string) => row(id, `v-${m}`, { m });

  it('a rename needs who holds something in its list: a row put in under that key stays', () => {
    const run = (rules = RULES) =>
      new Scene(marked(1), true, rules).a(put(5, 'm'), 1).a(cell(1, 'id', 5));
    const s = run().end(1).deliver();
    expect(s.docs()).toEqual(
      both({ rows: [row(5, 't1', { m: 'r1' }), has(5, 'm')] }),
    );
    expect(s.faults()).toEqual([]);
    const alone = run(off({ renamer: 'alone' }))
      .end(1)
      .deliver();
    expect(alone.docs()[0]['rows']).toHaveLength(1);
    expect(alone.faults()).toContain(
      'P2 a published value is lost, nobody wrote there',
    );
  });

  it('an edit of any row waits with a rename in the list, and falls with it, named', () => {
    const s = new Scene(two, true)
      .a(cell(1, 'id', 5), 1)
      .a(cell(2, 't', 'edit'));
    expect(s.sent()).toEqual([]);
    s.abort(1).deliver();
    expect([s.docs(), s.sent(), s.faults()]).toEqual([both(two), [], []]);
    expect(s.w.at('A').dropped.map((l) => l.at)).toEqual([['rows/2/t']]);
  });

  it('two transactions that need each other by a rename: the first to end goes first', () => {
    // it puts a row in under a key that is not free yet: named, and what is in it
    const waits = new Scene(marked(1), true)
      .a(cell(1, 't', 'T1'), 1)
      .a(cell(1, 'id', 5), 2)
      .a(put(1, 'm'), 1)
      .end(1, 2)
      .deliver();
    expect(waits.docs()).toEqual(both({ rows: [row(5, 'T1', { m: 'r1' })] }));
    expect([waits.lost(), waits.faults()]).toEqual([1, []]);
    // the rename goes first, to a key the other one had put a row under: both stand
    const stand = new Scene(marked(1), true)
      .a(put(5, 'm'), 1)
      .a(cell(1, 'id', 5), 2)
      .a(put(1, 'n'), 1)
      .end(2, 1)
      .deliver();
    expect(stand.docs()).toEqual(
      both({
        rows: [row(5, 't1', { m: 'r1' }), has(5, 'm'), has(1, 'n')],
      }),
    );
    expect([stand.lost(), stand.faults()]).toEqual([0, []]);
  });

  it('a row renamed on one replica and edited on another is there twice, with a transaction and with none', () => {
    const run = (txn?: number) => {
      const s = new Scene(marked(1), true)
        .a(cell(1, 'id', 5), txn)
        .b(cell(1, 't', 'B'));
      if (txn) s.end(txn);
      return s.deliver();
    };
    // the row is there under both keys; one held had the peer's edit in it when it was sent
    const end = (t: string) =>
      both({ rows: [row(5, t, { m: 'r1' }), row(1, 'B', { m: 'r1' })] });
    expect([run().docs(), run(1).docs()]).toEqual([end('t1'), end('B')]);
  });

  it('every history of three acts over two rows with renames keeps the promises', () => {
    const t = every(SMALL[6], RULES, undefined, 0, 3);
    expect([t.histories, faultsOf(t)]).toEqual([15_860, {}]);
  });

  it('what a rename is made of is needed through a second one', () => {
    const s = new Scene({ a: { b: 'b0' } })
      .a(set('a.b', 'SECRET'), 1)
      .a({ w: 'rename', p: 'a.b', to: 'c' }, 2)
      .a({ w: 'rename', p: 'a.c', to: 'b' })
      .abort(1)
      .end(2)
      .deliver();
    expect([s.sent(), s.faults()]).toEqual([[], []]);
  });

  it('a frontier keeps what was hidden when it was taken, for a transaction and for a plain write', () => {
    const run = (txn: number | undefined, rules = RULES) => {
      const s = new Scene({ x: 0 }, false, rules)
        .a(set('x', 'draft'), 1)
        .b(set('x', 'never'))
        .act({ t: 'mark', at: 'A' })
        .end(1)
        .act({ t: 'tick', at: 'A' })
        .act({ t: 'write', at: 'A', txn, scoped: true, w: set('x', 'fork') });
      if (txn) s.end(txn);
      return s.deliver();
    };
    for (const txn of [2, undefined]) {
      const s = run(txn);
      expect([s.live('x'), s.faults()]).toEqual(['AB', []]);
      expect(run(txn, off({ frontier: 'at-write' })).live('x')).toBe('A');
    }
    const late = run(2, off({ frontier: 'at-write' }));
    expect(late.faults()).toContain('P4 cites a write its author did not see');
  });

  it("a move hides a peer's move of its row, and no change that leaves the row in its order", () => {
    const rows = [1, 2, 3, 4].map((i) => row(i, `r${i}`));
    const run = (
      order: readonly number[],
      txn?: number,
      rules = RULES,
      w: Write = { w: 'top', id: 1 },
    ) => {
      const s = new Scene({ rows }, true, rules)
        .a({ w: 'bottom', id: 1 }, 1)
        .b(all((rs) => order.map((i) => rs[i])))
        .a(w, txn);
      if (txn) s.end(txn);
      return s.abort(1).deliver();
    };
    for (const txn of [undefined, 2]) {
      const s = run([1, 2, 0, 3], txn);
      expect([s.live('rows'), s.faults()]).toEqual(['AB', []]);
      const cites = run([1, 2, 0, 3], txn, off({ moveHides: 'nothing' }));
      expect(cites.live('rows')).toBe('A');
      expect(cites.faults().join()).toContain(
        'cites a write its author did not see',
      );
      const edit = (order: readonly number[]) =>
        run(order, txn, RULES, cell(2, 't', 'edit')).live('rows');
      expect([edit([0, 2, 1, 3]), edit([1, 2, 0, 3])]).toEqual(['A', 'AB']);
    }
  });

  it('one write for two changes has the earliest view, the highest epoch and any bump', () => {
    const s = new Scene(two, true)
      .a(cell(1, 't', 'draft'), 1)
      .act({ t: 'write', at: 'B', bump: true, w: cell(2, 't', 'bumped') })
      .pass('B', 'A')
      .a(cell(2, 't', 'mine'), 1)
      .end(1)
      .deliver();
    expect(s.sent()).toMatchObject([
      [['set', 'rows', expect.anything(), expect.anything(), 1, '']],
    ]);
    expect(s.docs()).toEqual(both({ rows: [row(1, 'draft'), row(2, 'mine')] }));
    expect(s.faults()).toEqual([]);
  });

  // with keys given on both sides by the weaker law, `World.weakly`
  it.each([...RENAMES, ...ITEM_KINDS])('random histories: $name', (k) => {
    for (const how of ['end', 'mixed', 'abort'] as const)
      expect(faultsOf(sweep({ ...k, how }, 300))).toEqual({});
  });
  it('the weaker law tells a plain write that is dropped and not named', () => {
    const k = RENAMES.find((r) => r.weak) as Kinds;
    const t = sweep({ ...k, how: 'abort' }, 300, {
      ...RULES,
      undone: 'unsaid',
    });
    expect(Object.keys(faultsOf(t))).toEqual([SILENT]);
  });
});

describe('histories that random runs found', () => {
  const by =
    (at: Who, txn?: number, more: Partial<Act> = {}) =>
    (w: Write): Act =>
      ({ t: 'write', at, w, ...(txn && { txn }), ...more }) as Act;
  const [a, b, one, two] = [by('A'), by('B'), by('A', 1), by('A', 2)];
  const top = (id: string): Write => ({ w: 'top', id });
  const list = (v: string): Write =>
    set('rows', [
      { id: '1', t: v },
      { id: '9', t: v },
    ]);
  const end = (txn: number): Act => ({ t: 'end', at: 'A', txn });
  const takes = (at: Who, from: Who): Act => ({ t: 'take', at, from });
  const cut = (id: string): Write => ({ w: 'cut', id });
  const push = (id: string, v: string): Write => ({ w: 'push', id, v });
  const now = { now: true } as const;
  const found: Readonly<Record<string, readonly [readonly Act[], Setup?]>> = {
    'two own writes of a list beside a peer, and what is named elsewhere': [
      [
        by('A', 2, now)({ w: 'archive', id: '1' }),
        one({ w: 'archive', id: '3' }),
        by('B', undefined, now)(cell('1', 'u', 'v3')),
        end(1),
        a(cell('2', 'u', 'v6')),
      ],
    ],
    'a record over a leaf over a record that a transaction put there first': [
      [
        by('B', undefined, now)({ w: 'delete', p: 'a' }),
        b(set('a.b', 'v2')),
        takes('A', 'B'),
        one(set('a', { b: 'v5' })),
        two(set('a', 'v7')),
        by('A', undefined, now)(set('a', { b: 'v8' })),
      ],
    ],
    'an act that writes nothing sends what was pending': [
      [
        a(cell('1', 'u', 'v2')),
        by('A', 1, { ...now, bump: true })(top('1')),
        by('B', 11, { bump: true })(cell('3', 'u', 'v4')),
        takes('C', 'A'),
        by('C', undefined, now)(cut('1')),
      ],
      { keyed: true, peers: 3 },
    ],
    'a row put behind one that another transaction holds elsewhere': [
      [
        by('A', 1, now)(top('3')),
        by('A', 1, now)(top('2')),
        two(top('3')),
        end(2),
      ],
    ],
    'a move is over once its row is taken out, and hides nothing': [
      [
        by('B', undefined, now)(top('3')),
        by('A', undefined, now)({ w: 'bottom', id: '1' }),
        two(top('3')),
        b(top('1')),
        takes('A', 'B'),
        a(cut('2')),
        two(top('1')),
      ],
    ],
    'a write in a row of a list that a peer took away': [
      [
        b({ w: 'delete', p: 'rows' }),
        one(list('v2')),
        by('A', undefined, now)(list('v4')),
        b(set('rows.k', 'v6')),
        takes('A', 'B'),
      ],
      { keyed: true, start: TWO_ROWS },
    ],
    'a write in another row of the key a row is put in under': [
      [
        one(cell('1', 'id', '2')),
        two(cell('2', 'id', '5')),
        a(cell('5', 't', 'x')),
        two(cell('5', 'id', '2')),
        one(push('5', 'v5')),
        a(cell('2', 'id', '5')),
      ],
    ],
    'a rename with no place takes what needs it with it': [
      [
        one(cell('1', 'id', '5')),
        two(push('1', 'v1')),
        one(cell('1', 'id', '5')),
        two(push('1', 'v3')),
      ],
    ],
    'a list written where a record was, and a row put in': [
      [
        by('A', 3)(set('rows', { k: 'v1' })),
        by('A', 3)(set('rows', { k: 'v2' })),
        two(set('rows', [])),
        a(push('9', 'v4')),
      ],
    ],
  };
  it.each(Object.entries(found))('%s', (_, [acts, setup = { keyed: true }]) => {
    for (const how of ['end', 'mixed', 'abort'] as const) {
      const t = tally();
      add(t, acts, { setup, how }, RULES);
      expect(faultsOf(t)).toEqual({});
    }
  });
  it('an older value is not sent over a newer one under the name it was given', () => {
    const w = played(
      [
        two(set('a.c', 'old')),
        one({ w: 'rename', p: 'a.c', to: 'b' }),
        two(set('a.b', 'new')),
      ],
      { keyed: true },
    );
    expect(w.doc('B')['a']).toEqual({ b: 'new' });
  });
});

describe('directed: lists of plain values', () => {
  const setup = {
    keyed: false,
    bare: true,
    start: { tags: ['a', 'z'], in: [['p']] },
  };
  const item = (p: string, i: number | 'end', v: Val, txn?: number): Act => ({
    t: 'write',
    at: 'A',
    w: { w: 'item', p, i, v },
    txn,
  });
  const put = (p: string, i: number | 'end', v: Val, txn?: number): Act => ({
    t: 'write',
    at: 'A',
    w: { w: 'item-in', p, i, v },
    txn,
  });
  const ends = (acts: readonly Act[], rules: Partial<Rules> = {}) => {
    const w = played(acts, setup, { ...RULES, ...rules });
    return { docs: [w.doc('A'), w.doc('B')], faults: [...w.faults] };
  };

  it('an item put in and written again by one transaction is there with its last value', () => {
    const acts = [
      put('tags', 1, 'b', 1),
      item('tags', 1, 'c', 1),
      put('in.0', 'end', 'q', 1),
      item('in.0', 'end', 'r', 1),
    ];
    const end = { tags: ['a', 'c', 'z'], in: [['p', 'r']] };
    expect(ends(acts).docs).toEqual([end, end]);
    const gone = ends(acts, { put: 'goes' });
    expect(gone.docs[0]).toEqual({ tags: ['a', 'z'], in: [['p']] });
    expect(gone.faults).toContain(NOT_READ_BACK);
  });
  it('what is appended last stays last', () => {
    const acts = [
      put('tags', 'end', 'held', 1),
      put('tags', 'end', 'later'),
      put('tags', 'end', 'last', 2),
    ];
    const tags = (rules?: Partial<Rules>) =>
      ends(acts, rules).docs.map((doc) => (doc as Rec)['tags']);
    const end = ['a', 'z', 'held', 'later', 'last'];
    expect(tags()).toEqual([end, end]);
    expect(tags({ beside: 'as-made' })[0]).toEqual([
      ...['a', 'z', 'later', 'held', 'last'],
    ]);
  });
});
