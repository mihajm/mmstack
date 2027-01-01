import { describe, expect, it } from 'vitest';
import { createRegisterStore } from './register';
import { createRelay, type RelayRow, type RoomState } from './relay';
import { validateEnvelope } from './validate';
import {
  MESH_PROTO_VERSION,
  type OpEnvelope,
  type SeqEnvelope,
  type ServerMsg,
  type SyncOp,
  type SyncSibling,
  type WelcomeMsg,
} from './wire';

// Nothing in this package reads the stamps of an array, so a road that loses them loses them
// silently. Each spec sends them down one road and compares the text that comes out.

const ROWS = [
  { id: 1, title: 'milk', done: true },
  { id: 2, title: 'eggs', done: false },
];
const STAMPS = {
  base: '12sdyoh.17k2cya',
  origins: ['a', 'z'],
  dots: [[1, 1, 3]],
  places: [[[0, 'done'], [1]], [[0, 'title']]],
  seen: [[0, 1, 0, 2]],
} as const;
const MET = { origins: ['z'], seen: [[0, 1, 3]] } as const;

const env = (
  origin: string,
  p: number,
  ops: readonly object[],
  over: Partial<OpEnvelope> = {},
): OpEnvelope => ({
  proto: MESH_PROTO_VERSION,
  instance: 'g',
  origin,
  writer: origin,
  version: 1,
  hlc: { p, l: 0 },
  policyVersion: 0,
  ops: ops.map((op) => ({ cites: [], epoch: 0, ...op }) as unknown as SyncOp),
  ...over,
});
const root = { kind: 'set', path: [], next: { todos: [] } };
const list = { kind: 'set', path: ['todos'], next: ROWS, st: STAMPS };
const bare = { kind: 'set', path: ['todos'], next: ROWS };
const gone = { kind: 'delete', path: ['todos'], prev: ROWS, st: MET };
const clear = { kind: 'clear', path: ['todos'], st: MET };

const KINDS = [
  ['set', list, STAMPS],
  ['delete', gone, MET],
  ['clear', clear, MET],
] as const;

const text = (v: unknown): string => JSON.stringify(v);

describe('validateEnvelope: the stamps of an array', () => {
  const verdict = (op: object, over: Partial<OpEnvelope> = {}) =>
    validateEnvelope(env('b', 5, [{ ...list, ...op }], over));
  const st = (over: object) => ({ st: { ...STAMPS, ...over } });

  it.each(KINDS)('accepts them beside a %s', (_kind, op) => {
    expect(validateEnvelope(env('b', 5, [op]))).toBeNull();
  });

  it.each([
    ['stamps', { st: null }],
    ['stamps', { st: [] }],
    ['stamps', { st: 'x' }],
    ['stamps-shape', st({ base: undefined })],
    ['stamps-shape', st({ origins: 'az' })],
    ['stamps-shape', st({ places: [[], [], []] })],
    ['stamps-shape', { next: 1 }],
    ['stamps-shape', { kind: 'delete' }],
    ['stamps-shape', { kind: 'clear' }],
    ['stamps-origins', st({ origins: ['a', 'a'] })],
    ['stamps-origins', st({ origins: ['a', ''] })],
    ['stamps-origins', st({ origins: ['a', 'z\u0001'] })],
    ['stamps-dot', st({ dots: [[2, 1, 3]] })],
    ['stamps-dot', st({ dots: [[1, 1]] })],
    ['stamps-epoch', st({ dots: [[1, 1, 3, 1]] })],
    ['stamps-ahead', st({ dots: [[1, 5, 0]] })],
    ['stamps-seen', st({ seen: [[0, 5, 0]] })],
    ['stamps-seen', st({ seen: [[0, 1, 0, -1]] })],
    ['stamps-seen', st({ seen: [[0, 1, 0, 1, 0]] })],
    [
      'stamps-seen',
      st({
        seen: [
          [0, 1, 0],
          [0, 1, 1],
        ],
      }),
    ],
    ['stamps-place', st({ places: [[[2]], []] })],
    ['stamps-seen', st({ seen: [[0, 1, 0, 5]] })],
    ['stamps-shape', { kind: 'clear', st: { ...MET, dots: [] } }],
    [
      'stamps-place',
      st({
        places: [
          [
            [0, 'done'],
            [0, 'done'],
          ],
          [],
        ],
      }),
    ],
    ['stamps-place', st({ places: [[[0, 'title', 'x']], []] })],
  ])('refuses the envelope: %s', (reason, op) => {
    expect(verdict(op)).toBe(reason);
  });

  it.each([
    ['one place of two writes', st({ places: [[[0]], [[0]]] })],
    [
      'one write at two epochs',
      {
        epoch: 1,
        ...st({
          dots: [
            [1, 1, 3],
            [1, 1, 3, 1],
          ],
          places: [[], [[0]], [[1]]],
        }),
      },
    ],
    ['what went with this very write', st({ seen: [[0, 1, 0, 4]] })],
    ['a key it does not know', st({ later: 1 })],
    [
      'a key it does not know beside a clear',
      { kind: 'clear', st: { ...MET, later: 1 } },
    ],
  ])('accepts %s', (_what, op) => {
    expect(verdict(op)).toBeNull();
  });

  // what a structured clone can hand back: the same data, made by another realm
  const otherRealm = Object.create(null) as object;
  const foreign = <T>(value: T): T => {
    if (Array.isArray(value)) return value.map(foreign) as T;
    if (typeof value !== 'object' || value === null) return value;
    const copy = Object.create(otherRealm) as Record<string, unknown>;
    for (const [k, v] of Object.entries(value)) copy[k] = foreign(v);
    return copy as T;
  };

  it.each(KINDS)('accepts them from another realm beside a %s', (_kind, op) => {
    const made = foreign(env('b', 5, [op]));
    expect(Object.getPrototypeOf(made.ops[0].st)).not.toBe(Object.prototype);
    expect(validateEnvelope(made)).toBeNull();
  });

  it('accepts a place inside a row of another realm', () => {
    const deep = {
      ...list,
      next: [{ id: 1, at: { x: 1 } }],
      st: { ...STAMPS, places: [[[0, 'at', 'x']], [[0, 'id']]] },
    };
    expect(validateEnvelope(env('b', 5, [deep]))).toBeNull();
    expect(validateEnvelope(foreign(env('b', 5, [deep])))).toBeNull();
  });

  it('reads them after the epoch and the cites of their op, and before its path is looked for twice', () => {
    const bad = { st: null };
    expect(verdict({ ...bad, epoch: -1 })).toBe('epoch');
    expect(verdict({ ...bad, cites: [{}] })).toBe('cites');
    expect(validateEnvelope(env('b', 5, [bare, { ...bare, ...bad }]))).toBe(
      'stamps',
    );
    expect(verdict(bad, { seed: 1 as unknown as true })).toBe('stamps');
  });
});

describe('RegisterStore: a sibling keeps the stamps of its write', () => {
  const siblingOf = (s: ReturnType<typeof createRegisterStore>) =>
    s.checkpoint().flatMap((r) => r.siblings)[0];

  it.each(KINDS)('a %s, also over a checkpoint', (_kind, op, stamps) => {
    const s = createRegisterStore();
    s.ingest(env('b', 5, [op]));
    expect(siblingOf(s).st).toEqual(stamps);
    expect(s.siblings(['todos'])[0].st).toEqual(stamps);
    const t = createRegisterStore();
    t.load(JSON.parse(text(s.checkpoint())));
    expect(text(t.checkpoint())).toBe(text(s.checkpoint()));
  });

  it('a delete of an old checkpoint loses the value it deleted and keeps its stamps', () => {
    const s = createRegisterStore();
    const old = {
      kind: 'delete',
      writer: 'b',
      origin: 'b',
      hlc: { p: 5, l: 0 },
      epoch: 0,
      prev: ROWS,
      st: MET,
    } as SyncSibling;
    s.load([{ path: ['todos'], siblings: [old], water: {} }]);
    expect(siblingOf(s)).not.toHaveProperty('prev');
    expect(siblingOf(s).st).toEqual(MET);
  });

  it('the seed of a cut holds them', () => {
    const s = createRegisterStore();
    s.ingest(env('b', 5, [list]));
    s.ingest(env('c', 6, [gone]));
    expect(s.compactionSeed()[0].siblings.map((x) => x.st)).toEqual([
      STAMPS,
      MET,
    ]);
  });

  it('a later write of the origin without stamps leaves none behind', () => {
    const s = createRegisterStore();
    s.ingest(env('b', 5, [list]));
    s.ingest(env('b', 6, [bare]));
    expect(siblingOf(s)).not.toHaveProperty('st');
  });

  it('without stamps the text of a checkpoint is what it was', () => {
    const s = createRegisterStore();
    s.ingest(env('b', 5, [{ ...bare, prev: [], st: undefined }]));
    expect(siblingOf(s)).not.toHaveProperty('st');
    expect(text(siblingOf(s))).toBe(
      `{"kind":"set","writer":"b","origin":"b","hlc":{"p":5,"l":0},"epoch":0,"value":${text(ROWS)},"prev":[]}`,
    );
  });
});

describe('the relay: stamps on every road out of a room', () => {
  const room = () => {
    const rows: RelayRow[] = [];
    const journal: SeqEnvelope[] = [];
    let stored = '';
    const store = (s: RoomState) => {
      stored = text({ ...s, registers: s.checkpoint(), journal });
    };
    const relay = createRelay({
      policy: { verifyCitations: true },
      onCommit: (_room, e, s) => {
        journal.push(e);
        store(s);
      },
      onRow: (_room, row) => void rows.push(row),
    });
    let rid = 0;
    const join = (origin: string, on = relay) => {
      const got: string[] = [];
      const conn = on.connect(
        { send: (m) => void got.push(text(m)), close: () => undefined },
        { writer: origin },
      );
      const hello = (seq?: number, instance?: string) =>
        conn.receive({
          t: 'hello',
          room: 'r',
          origin,
          proto: MESH_PROTO_VERSION,
          policyVersion: 0,
          rid: ++rid,
          seq,
          instance,
        });
      const messages = () => got.map((m) => JSON.parse(m) as ServerMsg);
      const welcome = () =>
        messages()
          .filter((m): m is WelcomeMsg => m.t === 'welcome')
          .at(-1) as WelcomeMsg;
      let version = 0;
      const write = (p: number, ops: readonly object[], over = {}) =>
        conn.receive({
          t: 'env',
          room: 'r',
          env: env(origin, p, ops, {
            version: ++version,
            instance: on.room('r')?.instance ?? '',
            ...over,
          }),
        });
      return { hello, messages, welcome, write };
    };
    const author = join('b');
    author.hello();
    author.write(4, [root]);
    author.write(5, [list]);
    return { relay, rows, join, author, stored: () => JSON.parse(stored) };
  };
  const stampsIn = (w: WelcomeMsg): unknown => {
    if (w.mode !== 'snapshot') return undefined;
    const at = (w.registers ?? w.seed ?? []).find((r) => r.path.length === 1);
    return at?.siblings[0].st;
  };

  it('the echo, and a snapshot for a late joiner', () => {
    const { author, join } = room();
    const echo = author
      .messages()
      .filter((m) => m.t === 'env')
      .at(-1) as { env: SeqEnvelope };
    expect((echo.env.ops[0] as SyncOp).st).toEqual(STAMPS);
    const late = join('c');
    late.hello();
    expect(stampsIn(late.welcome())).toEqual(STAMPS);
  });

  it('a delta', () => {
    const { relay, join } = room();
    const late = join('c');
    late.hello(1, relay.room('r')?.instance);
    const w = late.welcome();
    expect(w.mode).toBe('delta');
    expect(w.mode === 'delta' && w.envs[0].ops[0].st).toEqual(STAMPS);
  });

  it('a restored room: its registers and its journal', () => {
    const { relay, stored, join } = room();
    const again = createRelay({ policy: { verifyCitations: true } });
    expect(again.hydrate('r', stored())).toBe(true);
    const late = join('c', again);
    late.hello();
    expect(stampsIn(late.welcome())).toEqual(STAMPS);
    const behind = join('d', again);
    behind.hello(1, relay.room('r')?.instance);
    const w = behind.welcome();
    expect(w.mode === 'delta' && w.envs[0].ops[0].st).toEqual(STAMPS);
  });

  it('a cut: its row, its own welcome, and a joiner after it', () => {
    const { relay, author, rows, join } = room();
    expect(relay.cut('r', { reason: 'compaction' })).toBe(true);
    const row = rows.at(-1);
    expect(
      row?.kind === 'cut' &&
        row.record.seed.find((r) => r.path.length === 1)?.siblings[0].st,
    ).toEqual(STAMPS);
    expect(stampsIn(author.welcome())).toEqual(STAMPS);
    const late = join('c');
    late.hello();
    expect(stampsIn(late.welcome())).toEqual(STAMPS);
  });

  it('a migration that writes the list beside the root', () => {
    const { author, join } = room();
    author.write(9, [root, list], { schemaVersion: 1 });
    const late = join('c');
    late.hello();
    expect(late.welcome().index).toBe(1);
    expect(stampsIn(late.welcome())).toEqual(STAMPS);
  });

  it('refuses malformed stamps as any malformed envelope', () => {
    const violations: unknown[] = [];
    const relay = createRelay({
      onViolation: (_room, violation) => void violations.push(violation),
    });
    const conn = relay.connect(
      { send: () => undefined, close: () => undefined },
      { writer: 'b' },
    );
    conn.receive({
      t: 'hello',
      room: 'r',
      origin: 'b',
      proto: MESH_PROTO_VERSION,
      policyVersion: 0,
      rid: 1,
    });
    conn.receive({
      t: 'env',
      room: 'r',
      env: env('b', 5, [{ ...list, st: {} }], {
        instance: relay.room('r')?.instance,
      }),
    });
    expect(relay.room('r')?.seq ?? 0).toBe(0);
    expect(violations).toEqual([
      { writer: 'b', reason: 'malformed', detail: 'stamps-shape' },
    ]);
  });
});
