import { describe, expect, it } from 'vitest';
import {
  createRanges,
  cutOrigins,
  recordAdmission,
  type Ranges,
} from './ranges';
import {
  createRelay,
  type RelayOptions,
  type RelayRow,
  type RelaySocket,
  type RoomSnapshot,
  type RoomState,
} from './relay';
import {
  MESH_PROTO_VERSION,
  type ArrayStamps,
  type Dot,
  type GenerationState,
  type Hlc,
  type OpEnvelope,
  type RegisterCheckpoint,
  type SeqEnvelope,
  type ServerMsg,
  type SyncOp,
  type SyncSibling,
} from './wire';

// What a room keeps per origin, and how much of it a snapshot welcome carries: the receipts of the
// origin it is sent to, and `preCutMax` where that origin or the state in the welcome can ask for it.
// With `compaction.origins` the room drops both for an origin with no saved outbox that went silent.

const ROOM = 'r';
const at = (p: number) => ({ p, l: 0 });
const dot = (origin: string, p: number): Dot => ({ origin, hlc: at(p) });
const set = (
  path: string[],
  next: unknown,
  cites: Dot[] = [],
  st?: ArrayStamps,
): SyncOp => ({
  kind: 'set',
  path,
  next,
  cites,
  epoch: 0,
  ...(st ? { st } : {}),
});

type Welcome = Extract<ServerMsg, { t: 'welcome'; mode: 'snapshot' }>;

/**
 * A room whose clock is one count: every write is stamped above every earlier one. `from` is a
 * stored room it starts from, and how far its clock was.
 */
function room(
  options: RelayOptions = {},
  from?: { readonly snapshot: RoomSnapshot; readonly clock: number },
) {
  let state: RoomState | undefined;
  const rows: RelayRow[] = [];
  const envs: SeqEnvelope[] = [];
  const relay = createRelay({
    ...options,
    onCommit: (name, env, s) => {
      state = s;
      envs.push(env);
      return options.onCommit?.(name, env, s);
    },
    onRow: (name, row, s) => {
      state = s;
      rows.push(row);
      return options.onRow?.(name, row, s);
    },
  });
  if (from) expect(relay.hydrate(ROOM, from.snapshot)).toBe(true);
  let p = from?.clock ?? 0;
  let rid = 0;
  const join = (origin: string, passing?: unknown, earlier = 0) => {
    const got: ServerMsg[] = [];
    const socket: RelaySocket = { send: (m) => got.push(m) };
    const conn = relay.connect(socket, { writer: origin });
    let version = earlier;
    const hello = (): void =>
      conn.receive({
        t: 'hello',
        room: ROOM,
        origin,
        proto: MESH_PROTO_VERSION,
        policyVersion: 0,
        rid: ++rid,
        ...(passing === undefined ? {} : { passing: passing as true }),
      });
    hello();
    return {
      origin,
      hello,
      welcomes: (): Welcome[] =>
        got.filter(
          (m): m is Welcome => m.t === 'welcome' && m.mode === 'snapshot',
        ),
      welcome(): Welcome {
        const w = this.welcomes().at(-1);
        if (!w) throw new Error(`${origin} got no snapshot welcome`);
        return w;
      },
      /** One write under the generation the room is in now; answers its dot. */
      write: (...ops: SyncOp[]): Dot => {
        const env: OpEnvelope = {
          proto: MESH_PROTO_VERSION,
          instance: relay.room(ROOM)?.instance ?? '',
          origin,
          writer: origin,
          version: ++version,
          hlc: at(++p),
          policyVersion: 0,
          ops,
        };
        conn.receive({ t: 'env', room: ROOM, env });
        return { origin, hlc: env.hlc };
      },
      leave: () => conn.disconnect(),
    };
  };
  return {
    relay,
    rows,
    envs,
    join,
    clock: () => p,
    /** Cuts to the document as it is, or to `seed`. */
    cut: (seed?: readonly RegisterCheckpoint[]): GenerationState => {
      const now = state?.checkpoint() ?? from?.snapshot.registers ?? [];
      const cut = relay.cut(ROOM, { reason: 'rollback', seed: seed ?? now });
      expect(cut).toBe(true);
      return (state as RoomState).generation;
    },
    state: (): RoomState => {
      if (!state) throw new Error('nothing was stored yet');
      return state;
    },
  };
}

const names = (record: object): string[] => Object.keys(record).sort();

/**
 * A room after a cut in which each origin but `host` wrote once, before the cut:
 * `quiet` left nothing in the seed; `live` has a value in the registers; `named` had one in the
 * seed that was replaced since, so only the extent names it; `cited` has a watermark alone.
 */
function afterCut() {
  // without the cite check a room can hold a watermark above everything its origin wrote
  const r = room();
  const host = r.join('host');
  host.write(set([], {}));
  const writers = Object.fromEntries(
    ['quiet', 'live', 'named', 'cited'].map((origin) => {
      const x = r.join(origin);
      return [origin, { ...x, dot: x.write(set([origin], 1)) }];
    }),
  );
  host.write(set(['quiet'], 2, [writers['quiet'].dot]));
  host.write(set(['cited'], 2, [writers['cited'].dot]));
  r.relay.cut(ROOM, {
    reason: 'rollback',
    seed: r.state().checkpoint(),
  });
  host.write(set(['named'], 2, [writers['named'].dot]));
  host.write(set(['cited'], 3, [dot('cited', 900)]));
  return { ...r, host, writers };
}

describe('a snapshot welcome: what it carries of each origin', () => {
  it('the room is as described: traces in the registers and in the extent', () => {
    const { state } = afterCut();
    const registers = state().checkpoint();
    const siblings = new Set(
      registers.flatMap((x) => x.siblings.map((s) => s.origin)),
    );
    const water = new Set(registers.flatMap((x) => Object.keys(x.water)));
    const extent = new Set(
      Object.values(state().generation.extent).flatMap((x) => Object.keys(x)),
    );
    expect(names(state().generation.receipts)).toEqual(
      ['cited', 'host', 'live', 'named', 'quiet'].sort(),
    );
    expect([...siblings].sort()).toEqual(['host', 'live']);
    expect([...water]).toEqual(['cited']);
    expect([...extent].sort()).toEqual(['host', 'live', 'named']);
  });

  it('a newcomer gets no receipts, and preCutMax of the origins with a trace in what it is sent', () => {
    const { join, state } = afterCut();
    const w = join('late').welcome();
    expect(w.receipts).toEqual({});
    expect(names(w.preCutMax)).toEqual(['cited', 'host', 'live', 'named']);
    const kept = state().generation.preCutMax;
    for (const [origin, h] of Object.entries(w.preCutMax))
      expect(h).toEqual(kept[origin]);
  });

  it('an origin that comes back gets its own receipts and its own preCutMax, though it left no trace', () => {
    const { join, state } = afterCut();
    const w = join('quiet').welcome();
    expect(w.receipts).toEqual({ quiet: [[1, 1]] });
    expect(names(w.preCutMax)).toEqual([
      'cited',
      'host',
      'live',
      'named',
      'quiet',
    ]);
    expect(w.preCutMax['quiet']).toEqual(state().generation.preCutMax['quiet']);
  });

  it('what is stored carries every origin, before and after a welcome', () => {
    const { join, state, host, rows } = afterCut();
    join('late');
    host.write(set(['live'], 2));
    const all = ['cited', 'host', 'live', 'named', 'quiet'];
    expect(names(state().generation.receipts)).toEqual(all);
    expect(names(state().generation.preCutMax)).toEqual(all);
    const [row] = rows;
    if (row.kind !== 'cut') throw new Error('expected the cut row');
    expect(names(row.record.receipts)).toEqual(all);
    expect(names(row.record.preCutMax)).toEqual(all);
  });

  it('a name in the stamps of an array is no trace: nothing asks for its preCutMax', () => {
    const r = room();
    const host = r.join('host');
    host.write(set([], {}));
    const quiet = r.join('quiet').write(set(['list'], [1]));
    const st: ArrayStamps = {
      base: 'all',
      origins: ['quiet'],
      dots: [[0, quiet.hlc.p, quiet.hlc.l]],
      places: [[], [[0]]],
      seen: [[0, quiet.hlc.p, quiet.hlc.l]],
    };
    host.write(set(['list'], [1], [quiet], st));
    r.relay.cut(ROOM, { reason: 'rollback', seed: r.state().checkpoint() });
    const w = r.join('late').welcome();
    const list = (w.registers as readonly RegisterCheckpoint[]).find(
      (x) => x.path[0] === 'list',
    );
    expect(list?.siblings).toMatchObject([{ origin: 'host', st }]);
    expect(names(w.preCutMax)).toEqual(['host']);
    expect(names(r.state().generation.preCutMax)).toEqual(['host', 'quiet']);
  });
});

describe('the welcome that follows a cut', () => {
  it('is made for each member: its own receipts, and its own preCutMax beside the traced ones', () => {
    const r = room();
    const a = r.join('a');
    const b = r.join('b');
    const reader = r.join('reader');
    a.write(set([], {}));
    const left = b.write(set(['k'], 1));
    a.write(set(['k'], 2, [left]));
    r.relay.cut(ROOM, { reason: 'rollback', seed: r.state().checkpoint() });
    expect(a.welcome().receipts).toEqual({ a: [[1, 2]] });
    expect(b.welcome().receipts).toEqual({ b: [[1, 1]] });
    expect(reader.welcome().receipts).toEqual({});
    expect(a.welcome().preCutMax).toEqual({ a: at(3) });
    expect(b.welcome().preCutMax).toEqual({ a: at(3), b: at(2) });
    expect(reader.welcome().preCutMax).toEqual({ a: at(3) });
    for (const x of [b, reader])
      expect(x.welcome().seed).toEqual(a.welcome().seed);
  });

  it('is the room as of the cut, though a write is admitted before it is released', async () => {
    const owed: (() => void)[] = [];
    const r = room({
      onRow: () => new Promise<void>((done) => owed.push(done)),
    });
    const a = r.join('a');
    const b = r.join('b');
    a.write(set([], {}));
    b.write(set(['k'], 1));
    r.relay.cut(ROOM, { reason: 'rollback', seed: r.state().checkpoint() });
    const { seq } = r.relay.room(ROOM) as { seq: number };
    a.write(set(['k'], 2));
    expect(r.state().generation.receipts['a']).toEqual([[1, 2]]);
    expect(a.welcomes()).toHaveLength(1);

    for (const done of owed) done();
    await Promise.resolve();
    await Promise.resolve();
    expect(a.welcomes()).toHaveLength(2);
    expect(a.welcome()).toMatchObject({
      seq,
      wm: {},
      receipts: { a: [[1, 1]] },
      ranges: {},
      settled: {},
      firstStamps: {},
    });
    expect(b.welcome().receipts).toEqual({ b: [[1, 1]] });
  });

  it('reads the registers once, however many members it is made for', () => {
    const readsWith = (members: number): number => {
      const r = room();
      r.join('host').write(set([], {}));
      for (let i = 1; i < members; i++) r.join(`m${i}`);
      let reads = 0;
      const counted: SyncSibling = {
        kind: 'set',
        value: {},
        writer: 'z',
        get origin() {
          reads++;
          return 'z';
        },
        hlc: at(900),
        epoch: 0,
      };
      r.relay.cut(ROOM, {
        reason: 'rollback',
        seed: [{ path: [], siblings: [counted], water: {} }],
      });
      return reads;
    };
    const one = readsWith(1);
    expect(one).toBeGreaterThan(0);
    expect(readsWith(10)).toBe(one);
    expect(readsWith(100)).toBe(one);
  });
});

const after = (afterCuts: number): RelayOptions => ({
  compaction: { origins: { afterCuts } },
});
/** What a host stores at a commit, as it would hand it back. */
const stored = (state: RoomState): RoomSnapshot =>
  structuredClone({
    seq: state.seq,
    registers: state.checkpoint(),
    empty: state.empty,
    wm: state.wm,
    ranges: state.ranges,
    settled: state.settled,
    everMax: state.everMax,
    refused: state.refused,
    schemaVersion: state.schemaVersion,
    generation: state.generation,
  });

/** A room of `host`, which is saved, and of `gone`, which wrote once at `k` and was replaced there. */
function withGone(
  options: RelayOptions,
  { passing }: { readonly passing?: unknown } = { passing: true },
) {
  const r = room(options);
  const host = r.join('host');
  host.write(set([], {}));
  const gone = r.join('gone', passing);
  const left = gone.write(set(['k'], 1));
  host.write(set(['k'], 2, [left]));
  return { ...r, host, gone, left };
}
const kept = (g: GenerationState, origin: string) => ({
  receipts: Object.hasOwn(g.receipts, origin),
  preCutMax: Object.hasOwn(g.preCutMax, origin),
  passing: g.passing?.[origin],
});
/** A document with nothing in it but the root `host` set. */
const EMPTY_DOC: readonly RegisterCheckpoint[] = [
  {
    path: [],
    siblings: [
      {
        kind: 'set',
        value: {},
        writer: 'host',
        origin: 'host',
        hlc: at(1),
        epoch: 0,
      },
    ],
    water: {},
  },
];
const NOTHING = { receipts: false, preCutMax: false, passing: undefined };

describe('which origins a room marks as passing', () => {
  it.each<[string, unknown, number | undefined]>([
    ['a member that said so', true, 0],
    ['a member that said nothing', undefined, undefined],
    ['a member that said something else', 'yes', undefined],
    ['a member that said false', false, undefined],
  ])('the first write of %s', (_, passing, mark) => {
    const { state } = withGone(after(8), { passing });
    expect(state().generation.passing).toEqual(
      mark === undefined ? {} : { gone: mark },
    );
  });

  it('a hello alone marks nothing', () => {
    const { join, host, state } = withGone(after(8));
    join('reader', true);
    host.write(set(['x'], 1));
    expect(state().generation.passing).toEqual({ gone: 0 });
  });

  it('an origin the room holds receipts of is never marked later', () => {
    const { join, state } = withGone(after(8), {});
    join('gone', true, 1).write(set(['x'], 1));
    expect(state().generation.receipts['gone']).toEqual([[1, 2]]);
    expect(state().generation.passing).toEqual({});
  });

  it('a write from a member that did not say so removes the mark', () => {
    const { join, state, cut } = withGone(after(1));
    const again = join('gone', undefined, 1);
    expect(state().generation.passing).toEqual({ gone: 0 });
    again.write(set(['k'], 3, []));
    expect(state().generation.passing).toEqual({});
    cut(EMPTY_DOC);
    cut(EMPTY_DOC);
    expect(kept(cut(EMPTY_DOC), 'gone').receipts).toBe(true);
  });

  it('a room with no limit marks them too, so that a limit set later finds them', () => {
    const { state } = withGone({});
    expect(state().generation.passing).toEqual({ gone: 0 });
  });
});

describe('how old a passing origin is', () => {
  it('its age is the last generation it was admitted in, written at the cut that closes it', () => {
    const { gone, cut, state } = withGone(after(8));
    expect(cut().passing).toEqual({ gone: 0 });
    cut();
    gone.write(set(['x'], 1));
    // the room knows it from the versions of the open generation; the age follows at the cut
    expect(state().generation.passing).toEqual({ gone: 0 });
    expect(cut().passing).toEqual({ gone: 2 });
    expect(cut().passing).toEqual({ gone: 2 });
  });

  it('a room rebuilt from a checkpoint and the envelopes after it knows a later write', () => {
    const r = withGone(after(1));
    r.cut();
    const old = stored(r.state());
    const [env] = [r.gone.write(set(['k'], 3, []))].map(
      () => r.envs.at(-1) as SeqEnvelope,
    );
    const generation = old.generation as GenerationState;
    const evidence = {
      ranges: new Map(
        Object.entries(old.ranges ?? {}).map(([o, x]) => [o, createRanges(x)]),
      ),
      settled: new Map(Object.entries(old.settled ?? {})),
      firstStamps: new Map(Object.entries(generation.firstStamps)),
      receipts: new Map(
        Object.entries(generation.receipts).map(([o, x]) => [
          o,
          createRanges(x),
        ]),
      ),
    };
    recordAdmission(evidence, env);
    const record = (m: ReadonlyMap<string, { toJSON(): unknown }>) =>
      Object.fromEntries([...m].map(([o, x]) => [o, x.toJSON()]));
    const rebuilt = room(after(1), {
      snapshot: {
        ...old,
        seq: env.seq,
        ranges: record(evidence.ranges) as RoomSnapshot['ranges'],
        settled: Object.fromEntries(evidence.settled),
        generation: {
          ...generation,
          firstStamps: Object.fromEntries(evidence.firstStamps),
          receipts: record(evidence.receipts) as GenerationState['receipts'],
        },
      },
      clock: r.clock(),
    });
    // its last write is of generation 1: the cut into 2 is one cut later
    expect(kept(rebuilt.cut(EMPTY_DOC), 'gone')).toEqual({
      receipts: true,
      preCutMax: true,
      passing: 1,
    });
    expect(kept(rebuilt.cut(EMPTY_DOC), 'gone')).toEqual(NOTHING);
  });

  it('a room rebuilt from before its first write lost the mark, and keeps the origin', () => {
    const r = withGone(after(1));
    const g = r.state().generation;
    const { passing: _, ...unmarked } = g;
    const rebuilt = room(after(1), {
      snapshot: {
        ...stored(r.state()),
        generation: { ...unmarked, passing: {} },
      },
      clock: r.clock(),
    });
    for (let i = 0; i < 4; i++)
      expect(kept(rebuilt.cut(), 'gone').receipts).toBe(true);
  });
});

describe('a passing origin silent for longer than the limit', () => {
  it.each([1, 2, 3])(
    'with a limit of %i both of its records and its mark go together, at the cut after',
    (limit) => {
      const { cut } = withGone(after(limit));
      // written in generation 0: the cut into `limit` is the last that keeps it
      for (let n = 1; n <= limit; n++)
        expect(kept(cut(), 'gone')).toEqual({
          receipts: true,
          preCutMax: true,
          passing: 0,
        });
      const g = cut();
      expect(kept(g, 'gone')).toEqual(NOTHING);
      expect(g.floor).toBe(1);
      expect(kept(g, 'host')).toEqual({
        receipts: true,
        preCutMax: true,
        passing: undefined,
      });
    },
  );

  it('one that writes again is as young as that write', () => {
    const { gone, cut } = withGone(after(1));
    cut();
    gone.write(set(['k'], 3, []));
    expect(kept(cut(EMPTY_DOC), 'gone').passing).toBe(1);
    expect(kept(cut(EMPTY_DOC), 'gone')).toEqual(NOTHING);
  });

  it('a value of it in the seed keeps everything, for as long as it is there', () => {
    const r = room(after(1));
    const host = r.join('host');
    host.write(set([], {}));
    const live = r.join('gone', true).write(set(['k'], 1));
    for (let i = 0; i < 4; i++) {
      const g = r.cut();
      expect(kept(g, 'gone')).toEqual({
        receipts: true,
        preCutMax: true,
        passing: 0,
      });
      expect(g.floor).toBe(0);
    }
    host.write(set(['k'], 2, [live]));
    const g = r.cut();
    expect(kept(g, 'gone')).toEqual(NOTHING);
    expect(g.floor).toBe(4);
  });

  it('a saved origin is kept, however long it is silent', () => {
    const { cut } = withGone(after(1), {});
    for (let i = 0; i < 6; i++) {
      const g = cut();
      expect(kept(g, 'gone').receipts).toBe(true);
      expect(kept(g, 'gone').preCutMax).toBe(true);
      expect(g.floor).toBe(0);
    }
  });

  it('receipts and preCutMax of a marked origin are never one without the other', () => {
    const r = room(after(2));
    const host = r.join('host');
    host.write(set([], {}));
    const all = Array.from({ length: 6 }, (_, i) => r.join(`p${i}`, true));
    let dropped = 0;
    for (let n = 0; n < 12; n++) {
      for (const [i, x] of all.entries())
        if (n % (i + 1) === 0) {
          const own = x.write(set([x.origin], n));
          if (i % 2) host.write(set([x.origin], 'h', [own]));
        }
      const g = r.cut();
      for (const x of all) {
        const { receipts, preCutMax, passing } = kept(g, x.origin);
        expect(preCutMax).toBe(receipts);
        expect(passing !== undefined).toBe(receipts);
        if (!receipts) dropped++;
      }
    }
    expect(dropped).toBeGreaterThan(0);
  });

  it('a dropped origin that writes again is a new one, and its old number binds nothing', () => {
    const { gone, cut, state } = withGone(after(1));
    cut();
    cut();
    gone.write(set(['x'], 1));
    expect(state().generation.receipts['gone']).toEqual([[2, 2]]);
    expect(state().generation.passing).toEqual({ gone: 2 });
  });

  it('the number of an origin with no receipts is kept, and binds a write it had not heard back about', () => {
    const { cut, host } = withGone(after(1));
    const shows = (origin: string): RegisterCheckpoint => ({
      path: ['k'],
      siblings: [
        { kind: 'set', value: 1, writer: origin, origin, hlc: at(2), epoch: 0 },
      ],
      water: {},
    });
    cut(EMPTY_DOC);
    expect(kept(cut(EMPTY_DOC), 'gone')).toEqual(NOTHING);
    // a rollback to a document from when its value was there
    const back = cut([...EMPTY_DOC, shows('gone')]);
    expect(kept(back, 'gone')).toEqual({ ...NOTHING, preCutMax: true });
    expect(back.preCutMax['gone']).toEqual(at(2));
    expect(back.floor).toBe(1);
    host.write(set(['k'], 9, [dot('gone', 2)]));
    for (let i = 0; i < 3; i++)
      expect(kept(cut(), 'gone')).toEqual({ ...NOTHING, preCutMax: true });
  });

  it('a relay set back to before a write, then to a document that shows it, does not take it again', () => {
    // `s` has a saved outbox: nothing would ever tell it that the room forgot
    const first = room(after(8));
    first.join('host').write(set([], {}));
    const before = { snapshot: stored(first.state()), clock: first.clock() };
    first.cut();
    const own = first.join('s').write(set(['k'], 1));
    const shown = first.state().checkpoint();

    const r = room(after(8), before);
    const host = r.join('host', undefined, 1);
    r.cut(shown);
    host.write(set(['x'], 0), set(['k'], 2, [own]));
    expect(r.cut().preCutMax['s']).toEqual(own.hlc);
    const s = r.join('s');
    expect(s.welcome().preCutMax['s']).toEqual(own.hlc);
    expect(r.state().generation.receipts['s']).toBeUndefined();
  });
});

describe('the floor of a room', () => {
  it('stays 0 in a room that dropped nothing, though it has a limit and is cut often', () => {
    const r = room(after(1));
    const host = r.join('host');
    host.write(set([], {}));
    r.join('reader', true);
    for (let i = 0; i < 5; i++) expect(r.cut().floor).toBe(0);
    expect(r.join('late', true).welcome().floor).toBe(0);
  });

  it('rises at a cut that drops an origin and stays there; every welcome carries it', () => {
    const { cut, join, rows } = withGone(after(1));
    cut();
    expect(cut().floor).toBe(1);
    expect(cut().floor).toBe(1);
    const next = join('next', true);
    expect(next.welcome().floor).toBe(1);
    next.write(set(['k'], 7, []));
    cut(EMPTY_DOC);
    expect(next.welcome().floor).toBe(1);
    expect(cut(EMPTY_DOC).floor).toBe(4);
    expect(next.welcome()).toMatchObject({ index: 5, floor: 4, receipts: {} });
    const row = rows.at(-1);
    if (row?.kind !== 'cut') throw new Error('expected the cut row');
    expect(row.record).toMatchObject({ floor: 4, passing: {} });
  });

  it.each<[string, RelayOptions]>([
    ['a larger limit', after(8)],
    ['no limit', {}],
  ])('outlives a restart with %s', (_, options) => {
    const r = withGone(after(1));
    r.cut();
    expect(r.cut().floor).toBe(1);
    const next = room(options, {
      snapshot: stored(r.state()),
      clock: r.clock(),
    });
    // a client that holds generation 0 and comes back with a write in flight is told by this
    expect(next.join('gone', true).welcome()).toMatchObject({
      index: 2,
      floor: 1,
      receipts: {},
    });
    expect(next.cut().floor).toBe(1);
  });

  it('never falls: a drop under a larger limit leaves the higher one', () => {
    const r = room(after(1));
    const host = r.join('host');
    host.write(set([], {}));
    const live = r.join('live', true).write(set(['k'], 1));
    for (let i = 0; i < 3; i++) r.cut();
    host.write(set(['x'], 1, [r.join('gone', true).write(set(['x'], 0))]));
    r.cut();
    expect(r.cut().floor).toBe(4);

    const next = room(after(3), {
      snapshot: stored(r.state()),
      clock: r.clock(),
    });
    next.join('other').write(set(['k'], 2, [live]));
    const g = next.cut();
    expect(kept(g, 'live')).toEqual(NOTHING);
    expect(g).toMatchObject({ index: 6, floor: 4 });
  });

  it('a restart keeps the marks: the origin goes at the cut it would have gone at', () => {
    const r = withGone(after(2));
    r.cut();
    const next = room(after(2), {
      snapshot: stored(r.state()),
      clock: r.clock(),
    });
    expect(kept(next.cut(), 'gone').passing).toBe(0);
    expect(kept(next.cut(), 'gone')).toEqual(NOTHING);
  });

  it('a member replaced by its own second hello before two cuts are released gets one welcome, with the floor of then', async () => {
    const owed: (() => void)[] = [];
    const r = room({
      ...after(1),
      onRow: () => new Promise<void>((done) => owed.push(done)),
    });
    const host = r.join('host');
    host.write(set([], {}));
    const a = r.join('a', true);
    host.write(set(['k'], 2, [a.write(set(['k'], 1))]));
    const before = a.welcomes().length;
    r.cut();
    r.cut();
    a.hello();
    while (owed.length) {
      owed.shift()?.();
      await new Promise((done) => setTimeout(done));
    }
    expect(a.welcomes()).toHaveLength(before + 1);
    expect(a.welcome()).toMatchObject({ index: 2, floor: 1, receipts: {} });
  });
});

describe('a room whose limit is off', () => {
  it.each<[string, RelayOptions]>([
    ['no option', {}],
    ['0', after(0)],
    ['-1', after(-1)],
    ['1.5', after(1.5)],
    ['NaN', after(NaN)],
    ['Infinity', after(Infinity)],
    ['a string', after('2' as unknown as number)],
  ])('%s: nothing is dropped and the floor is 0', (_, options) => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { cut } = withGone(options);
    // a number that turns nothing on is told, an absent one is not
    expect(warned.mock.calls.map(([line]) => line)).toEqual(
      options.compaction
        ? [expect.stringContaining('compaction.origins.afterCuts')]
        : [],
    );
    warned.mockRestore();
    for (let i = 0; i < 5; i++) {
      const g = cut();
      expect(kept(g, 'gone')).toEqual({
        receipts: true,
        preCutMax: true,
        passing: 0,
      });
      expect(g.floor).toBe(0);
    }
  });
});

describe('a host that follows the rows with the shared steps', () => {
  const later = (a: Hlc, b: Hlc | undefined): boolean =>
    !b || a.p > b.p || (a.p === b.p && a.l > b.l);
  /** What a host holds of a room, kept by `recordAdmission` and `cutOrigins` alone. */
  function follower(afterCuts: number | undefined) {
    const evidence = {
      ranges: new Map<string, Ranges>(),
      settled: new Map<string, Hlc>(),
      everMax: new Map<string, Hlc>(),
      receipts: new Map<string, Ranges>(),
      passing: new Map<string, number>(),
    };
    let index = 0;
    let floor = 0;
    return {
      commit: (env: SeqEnvelope, state: RoomState): void =>
        recordAdmission(evidence, env, {
          passing: Object.hasOwn(state.generation.passing ?? {}, env.origin),
          generation: index,
        }),
      cut: (
        entering: readonly RegisterCheckpoint[],
        seed: readonly RegisterCheckpoint[],
      ): void => {
        const preCutMax = new Map(evidence.everMax);
        const raise = (origin: string, h: Hlc): void => {
          if (later(h, preCutMax.get(origin))) preCutMax.set(origin, h);
        };
        for (const r of entering) {
          for (const x of r.siblings) raise(x.origin, x.hlc);
          for (const [origin, h] of Object.entries(r.water)) raise(origin, h);
        }
        floor = cutOrigins(
          { ...evidence, preCutMax },
          { closed: index, floor, seed, afterCuts },
        );
        index += 1;
        evidence.ranges.clear();
        evidence.settled.clear();
        evidence.everMax.clear();
        for (const [origin, h] of preCutMax) evidence.everMax.set(origin, h);
      },
      record: () => ({
        index,
        floor,
        passing: Object.fromEntries(evidence.passing),
        receipts: Object.fromEntries(
          [...evidence.receipts].map(([o, r]) => [o, r.toJSON()]),
        ),
      }),
      preCutMax: () => Object.fromEntries(evidence.everMax),
    };
  }
  const recordOf = (g: GenerationState) => ({
    index: g.index,
    floor: g.floor ?? 0,
    passing: g.passing ?? {},
    receipts: g.receipts,
  });

  it.each([undefined, 1, 2, 3])(
    'with a limit of %s it holds the record the room holds, after every write and every cut',
    (afterCuts) => {
      let dropped = 0;
      let left = 0;
      for (let seed = 1; seed <= 40; seed++) {
        let x = seed * 2654435761;
        const next = (n: number): number => {
          x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
          return x % n;
        };
        const host = follower(afterCuts);
        const r = room({
          ...(afterCuts === undefined ? {} : after(afterCuts)),
          onCommit: (_, env, state) => {
            host.commit(env, state);
            expect(host.record()).toEqual(recordOf(state.generation));
          },
        });
        r.join('host').write(set([], {}));
        const versions = new Map<string, number>();
        for (let step = 0; step < 60; step++) {
          if (next(10) < 7) {
            const origin = `o${next(6)}`;
            const writer = r.join(
              origin,
              next(4) === 0 ? undefined : true,
              versions.get(origin) ?? 0,
            );
            const was = Object.hasOwn(
              r.state().generation.passing ?? {},
              origin,
            );
            writer.write(set([`k${next(3)}`], step));
            versions.set(origin, (versions.get(origin) ?? 0) + 1);
            writer.leave();
            const is = Object.hasOwn(
              r.state().generation.passing ?? {},
              origin,
            );
            if (was && !is) left += 1;
            continue;
          }
          const before = Object.keys(r.state().generation.receipts).length;
          const entering = next(2) === 0 ? r.state().checkpoint() : EMPTY_DOC;
          const g = r.cut(entering);
          const row = r.rows.at(-1);
          if (row?.kind !== 'cut') throw new Error('the cut wrote no row');
          host.cut(entering, row.record.seed);
          expect(host.record()).toEqual(recordOf(g));
          expect(host.preCutMax()).toEqual(g.preCutMax);
          dropped += before - Object.keys(g.receipts).length;
        }
      }
      // the runs reach what they are about: origins are forgotten, and origins leave the list
      expect(dropped > 0).toBe(afterCuts !== undefined);
      expect(left).toBeGreaterThan(0);
    },
  );
});
