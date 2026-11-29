import type { DecidedTest, SpecDecision } from './decision';
import { names, pick, placeKey, type Seen } from './pick';
import type { FileRecording, TestWindow } from './recorder';
import { offsetAt, recording } from './recording';
import { SOURCE_FACTS, type Tree } from './tree';

const at = (line: number, column = 1) => ({ line, column });

const seen = (
  path: string[],
  place: { line: number; column: number },
  skipped = false,
): Seen => ({ path, ...place, skipped });

const node = (v: string) => ({ result: { state: 'pass', v } });

function decision(
  places: Record<string, string>,
  tests: Record<string, DecidedTest>,
): SpecDecision {
  return { format: 1, places, tests };
}

const runs = (p: ReturnType<typeof pick>) => Object.fromEntries(p.run);
const replays = (p: ReturnType<typeof pick>) =>
  Object.fromEntries(
    [...p.replay].map(([i, n]) => [i, (n['result'] as { v: string }).v]),
  );

const PLACES = { '1:1': 'cb:a', '2:1': 'cb:b', '3:1': 'cb:c' };

describe('pick: one condition at a time', () => {
  it('replays every test the decision holds with a node, tied to the same registration', () => {
    const p = pick(
      decision(PLACES, {
        a: { cb: 'cb:a', replay: node('A') },
        b: { cb: 'cb:b', replay: node('B') },
      }),
      [seen(['a'], at(1)), seen(['b'], at(2))],
      [],
    );
    expect(runs(p)).toEqual({});
    expect(replays(p)).toEqual({ 0: 'A', 1: 'B' });
  });

  it('runs a test the decision does not hold', () => {
    const p = pick(
      decision(PLACES, { a: { cb: 'cb:a', replay: node('A') } }),
      [seen(['a'], at(1)), seen(['b'], at(2))],
      [],
    );
    expect(runs(p)).toEqual({ 1: 'not in the decision' });
    expect(replays(p)).toEqual({ 0: 'A' });
  });

  it('runs a test whose registration is another one now', () => {
    const p = pick(
      decision(PLACES, { a: { cb: 'cb:a', replay: node('A') } }),
      [seen(['a'], at(2))],
      [],
    );
    expect(runs(p)).toEqual({ 0: 'registration moved' });
    expect(replays(p)).toEqual({});
  });

  it('runs a test that was recorded with no registration and now has one', () => {
    const p = pick(
      decision(PLACES, { a: { replay: node('A') } }),
      [seen(['a'], at(1))],
      [],
    );
    expect(runs(p)).toEqual({ 0: 'registration moved' });
  });

  it('runs a test the main process has a reason to run', () => {
    const p = pick(
      decision(PLACES, { a: { cb: 'cb:a', run: true } }),
      [seen(['a'], at(1))],
      [],
    );
    expect(runs(p)).toEqual({ 0: 'the main process runs it' });
    expect(replays(p)).toEqual({});
  });

  it('runs a test with nothing to replay', () => {
    const p = pick(
      decision(PLACES, { a: { cb: 'cb:a' } }),
      [seen(['a'], at(1))],
      [],
    );
    expect(runs(p)).toEqual({ 0: 'nothing to replay' });
    expect(replays(p)).toEqual({});
  });

  it('never replays a test the source skips now, and leaves it to the runner', () => {
    const p = pick(
      decision(PLACES, { a: { cb: 'cb:a', replay: node('A') } }),
      [seen(['a'], at(1), true)],
      [],
    );
    expect(runs(p)).toEqual({});
    expect(replays(p)).toEqual({});
  });

  it('runs every test of a set the runner runs together when one of them must run', () => {
    const p = pick(
      decision(PLACES, {
        a: { cb: 'cb:a', replay: node('A') },
        b: { cb: 'cb:b' },
        c: { cb: 'cb:c', replay: node('C') },
      }),
      [seen(['a'], at(1)), seen(['b'], at(2)), seen(['c'], at(3))],
      [[0, 1]],
    );
    expect(runs(p)).toEqual({
      0: 'runs together with one that runs',
      1: 'nothing to replay',
    });
    expect(replays(p)).toEqual({ 2: 'C' });
  });

  it('leaves a set alone when none of it must run', () => {
    const p = pick(
      decision(PLACES, {
        a: { cb: 'cb:a', replay: node('A') },
        b: { cb: 'cb:b', replay: node('B') },
      }),
      [seen(['a'], at(1)), seen(['b'], at(2))],
      [[0, 1]],
    );
    expect(runs(p)).toEqual({});
  });

  it('names a test in nested suites by its whole path', () => {
    const p = pick(
      decision(PLACES, {
        'outer > inner > a': { cb: 'cb:a', replay: node('A') },
      }),
      [seen(['outer', 'inner', 'a'], at(1))],
      [],
    );
    expect(p.names).toEqual([{ id: 'outer > inner > a', cb: 'cb:a' }]);
    expect(replays(p)).toEqual({ 0: 'A' });
  });

  it('numbers tests of one name in their order, and replays each its own node', () => {
    const p = pick(
      decision(PLACES, {
        t: { cb: 'cb:a', replay: node('first') },
        't#1': { cb: 'cb:a', replay: node('second') },
      }),
      [seen(['t'], at(1)), seen(['t'], at(1))],
      [],
    );
    expect(p.names.map((n) => n.id)).toEqual(['t', 't#1']);
    expect(replays(p)).toEqual({ 0: 'first', 1: 'second' });
  });

  it('runs a test with no location, and a test whose location is no place, and numbers them apart', () => {
    const p = pick(
      decision(PLACES, {
        't~0': { replay: node('X') },
        t: { cb: 'cb:a', replay: node('T') },
      }),
      [seen(['t'], at(0, 0)), seen(['t'], at(9)), seen(['u'], at(1))],
      [],
    );
    expect(p.names).toEqual([
      { id: 't~0' },
      { id: 't~1' },
      { id: 'u', cb: 'cb:a' },
    ]);
    expect(runs(p)).toEqual({
      0: 'not tied',
      1: 'not tied',
      2: 'not in the decision',
    });
  });

  it('replays a tied test after an untied one of the same name: an untied test takes no number of the tied', () => {
    const p = pick(
      decision(PLACES, {
        t: { cb: 'cb:a', replay: node('T') },
        u: { cb: 'cb:b', replay: node('U') },
      }),
      [seen(['t'], at(0, 0)), seen(['t'], at(1)), seen(['u'], at(2))],
      [],
    );
    expect(runs(p)).toEqual({ 0: 'not tied' });
    expect(replays(p)).toEqual({ 1: 'T', 2: 'U' });
  });

  it('does not take a name inherited by every object for a recorded test', () => {
    const p = pick(decision(PLACES, {}), [seen(['constructor'], at(1))], []);
    expect(runs(p)).toEqual({ 0: 'not in the decision' });
  });
});

describe('pick: the conditions composed', () => {
  it('a skipped test with no result does not pull its concurrent set in', () => {
    const p = pick(
      decision(PLACES, {
        a: { cb: 'cb:a' },
        b: { cb: 'cb:b', replay: node('B') },
      }),
      [seen(['a'], at(1), true), seen(['b'], at(2))],
      [[0, 1]],
    );
    expect(runs(p)).toEqual({});
    expect(replays(p)).toEqual({ 1: 'B' });
  });

  it('a skipped test the main process runs pulls its concurrent set in', () => {
    const p = pick(
      decision(PLACES, {
        a: { cb: 'cb:a', run: true },
        b: { cb: 'cb:b', replay: node('B') },
      }),
      [seen(['a'], at(1), true), seen(['b'], at(2))],
      [[0, 1]],
    );
    expect(runs(p)).toEqual({
      0: 'the main process runs it',
      1: 'runs together with one that runs',
    });
  });

  it('nested suites, equal names, a concurrent set, a moved registration and a skip in one file', () => {
    const places = { ...PLACES, '4:1': 'cb:d', '5:1': 'cb:e' };
    const p = pick(
      decision(places, {
        's > t': { cb: 'cb:a', replay: node('t0') },
        's > t#1': { cb: 'cb:a', replay: node('t1') },
        's > k > c1': { cb: 'cb:b', replay: node('c1') },
        's > k > c2': { cb: 'cb:c', run: true },
        m: { cb: 'cb:a', replay: node('m') },
        z: { cb: 'cb:e', replay: node('z') },
      }),
      [
        seen(['s', 't'], at(1)),
        seen(['s', 't'], at(1)),
        seen(['s', 'k', 'c1'], at(2)),
        seen(['s', 'k', 'c2'], at(3)),
        seen(['m'], at(4)),
        seen(['z'], at(5), true),
        seen(['h'], at(0, 0)),
      ],
      [[2, 3]],
    );
    expect(runs(p)).toEqual({
      2: 'runs together with one that runs',
      3: 'the main process runs it',
      4: 'registration moved',
      6: 'not tied',
    });
    expect(replays(p)).toEqual({ 0: 't0', 1: 't1' });
  });
});

/** A tree that knows only where test registrations are, enough for `recording()` to name tests. */
function treeOf(text: string, places: Record<string, string>): Tree {
  const byOffset = new Map<number, string>();
  for (const [key, cb] of Object.entries(places)) {
    const [line, column] = key.split(':').map(Number);
    byOffset.set(offsetAt(text, line!, column!), cb);
  }
  return {
    fnUnit: new Map(),
    suiteBody: new Set(),
    suiteLocal: new Map(),
    regTest: new Map([...byOffset.values()].map((cb) => [`fn:${cb}`, cb])),
    p: { resolve: new Map(), facts: SOURCE_FACTS },
    registrationAt: (_spec: string, offset: number) => {
      const cb = byOffset.get(offset);
      return cb === undefined
        ? undefined
        : { kind: 'test', callback: `fn:${cb}` };
    },
  } as unknown as Tree;
}

describe('the names at collection are the names of the recording', () => {
  const text = ['a', 'b', 'c', 'd', 'e', ''].join('\n');
  const places = { '1:1': 'cb:1', '3:1': 'cb:3', '5:1': 'cb:5' };
  const cases: Seen[][] = [
    [seen(['x'], at(1)), seen(['x'], at(1)), seen(['x'], at(3))],
    [seen(['s', 'x'], at(1)), seen(['x'], at(3)), seen(['s', 'x'], at(5))],
    [seen(['x'], at(0, 0)), seen(['x'], at(2)), seen(['y'], at(5))],
    [seen(['x'], at(2)), seen(['x'], at(4)), seen(['x'], at(1), true)],
    [seen(['p', 'q'], at(5)), seen(['p', 'q'], at(3)), seen(['p'], at(1))],
  ];

  const fired: [Seen, string[]][][] = [
    [
      [seen(['x'], at(0, 0)), ['cb:1']],
      [seen(['x'], at(1)), ['cb:1']],
      [seen(['x'], at(3)), ['cb:3']],
    ],
    [
      [seen(['x'], at(2)), ['cb:3']],
      [seen(['x'], at(3)), ['cb:5']],
      [seen(['x'], at(1)), []],
      [seen(['x'], at(0, 0)), ['cb:5']],
      [seen(['x'], at(5)), ['cb:5']],
    ],
    [
      [seen(['y'], at(0, 0)), ['cb:1', 'cb:3']],
      [seen(['y'], at(0, 0)), ['cb:3']],
      [seen(['y'], at(5)), []],
      [seen(['y'], at(3), true), []],
    ],
  ];

  const compare = (tests: Seen[], fires: string[][] = []) => {
    const file: FileRecording = {
      format: 1,
      collected: tests.map((t, i) => ({
        id: `id${i}`,
        path: t.path,
        line: t.line,
        column: t.column,
        run: t.skipped ? 0 : 1,
        concurrent: 0,
      })),
      suites: [],
      file: { fns: [], dyn: [] },
      hooks: [],
      overlaps: [],
      together: [],
      stray: 0,
      hooksOverlap: 0,
      opaque: 0,
      modulesBefore: 0,
    };
    const windows = new Map<string, TestWindow>(
      fires.map((fns, i) => [
        `id${i}`,
        {
          fns: fns.map((cb) => `fn:${cb}`),
          dyn: [],
          unnamed: 0,
          access: [],
          timedOut: 0,
        },
      ]),
    );
    const rec = recording(
      treeOf(text, places),
      'a.spec.ts',
      file,
      windows,
      text,
    );
    expect(names(tests, places)).toEqual(
      rec.order.map((id) => {
        const cb = rec.tests[id]!.cb;
        return cb === undefined ? { id } : { id, cb };
      }),
    );
  };

  it.each(cases.map((c, i) => [i, c] as const))('case %i', (_i, tests) => {
    compare(tests);
  });

  it.each(fired.map((c, i) => [i, c] as const))(
    'case %i, with the callbacks each test fired',
    (_i, c) => {
      compare(
        c.map(([t]) => t),
        c.map(([, fns]) => fns),
      );
    },
  );

  it('keys a place as the runner reports a location', () => {
    expect(placeKey(12, 3)).toBe('12:3');
  });
});
