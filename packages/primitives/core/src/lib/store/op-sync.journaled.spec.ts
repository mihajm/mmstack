import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { compareHlc, createHlcClock, type Hlc } from './hlc';
import {
  OP_PROTO_VERSION,
  opSync,
  ownEpochs,
  validateEnvelope,
  type OpEnvelope,
  type OpSyncCheckpoint,
  type RegisterCheckpoint,
  type SyncOp,
  type SyncSibling,
} from './op-sync';

type S = { v: string; w?: string; n?: Record<string, string> };
type Path = readonly (string | number)[];

const envOf = (
  ops: SyncOp[],
  origin: string,
  p: number,
  version = 1,
): OpEnvelope => ({
  proto: OP_PROTO_VERSION,
  instance: 'g',
  origin,
  writer: 'w-' + origin,
  version,
  hlc: { p, l: 0 },
  policyVersion: 0,
  ops,
});

const setOp = (
  path: (string | number)[],
  next: unknown,
  epoch = 0,
  cites: SyncOp['cites'] = [],
): SyncOp => ({ kind: 'set', path, next, cites, epoch });

const sib = (
  origin: string,
  p: number,
  epoch: number,
  value: unknown = 'x',
): SyncSibling => ({
  kind: 'set',
  value,
  writer: 'w-' + origin,
  origin,
  hlc: { p, l: 0 },
  epoch,
});

const opAt = (e: OpEnvelope | undefined, path: string): SyncOp | undefined =>
  e?.ops.find((o) => o.path.join('.') === path);
const epochAt = (e: OpEnvelope | undefined, path: string): number | undefined =>
  opAt(e, path)?.epoch;

function client(
  opt: {
    floors?: Record<string, number>;
    instance?: string;
    wall?: number;
    initial?: S;
  } = {},
) {
  return TestBed.runInInjectionContext(() => {
    const s = signal<S>(opt.initial ?? { v: 'init', n: { x: 'i' } });
    const floor = new Map(Object.entries(opt.floors ?? {}));
    const calls: string[] = [];
    const holder = (path: Path): number => {
      calls.push(path.join('.'));
      return floor.get(path.join('.')) ?? 0;
    };
    const sync = opSync(s, {
      writer: 'w-me',
      origin: 'me',
      instance: opt.instance,
      policyVersion: 3,
      clock: createHlcClock(() => opt.wall ?? 1),
      ...(opt.floors ? { emissionFloor: holder } : {}),
    });
    const out: OpEnvelope[] = [];
    sync.subscribe((e) => out.push(e));
    const write = (next: S): OpEnvelope | undefined => {
      s.set(next);
      sync.flush();
      return out.at(-1);
    };
    return { s, sync, out, floor, calls, write };
  });
}

describe('opSync with an emissionFloor: the holder decides the floor', () => {
  it('a plain write is stamped at the holder’s number, asked once for its path', () => {
    const x = client({ floors: { v: 3 } });
    const env = x.write({ v: 'a', n: { x: 'i' } });
    expect(epochAt(env, 'v')).toBe(3);
    expect(x.calls).toEqual(['v']);
    x.sync.destroy();
  });

  it('a bump is one above the holder’s number', () => {
    const x = client({ floors: { v: 3 } });
    x.sync.override(() => x.s.set({ v: 'a', n: { x: 'i' } }));
    expect(epochAt(x.out.at(-1), 'v')).toBe(4);
    x.sync.destroy();
  });

  it('a generated clear takes the holder’s number at its own path', () => {
    const x = client({ floors: { n: 2, 'n.x': 5 } });
    x.sync.receive(envOf([setOp(['n', 'x'], 'p')], 'peer', 10));
    x.calls.length = 0;
    x.sync.emitOps([{ kind: 'set', path: ['n'], next: { y: '1' } }]);
    const env = x.out.at(-1);
    expect(epochAt(env, 'n')).toBe(2);
    expect(opAt(env, 'n.x')?.kind).toBe('clear');
    expect(epochAt(env, 'n.x')).toBe(5);
    expect([...x.calls].sort()).toEqual(['n', 'n.x']);
    x.sync.destroy();
  });

  it('a write in a scope opened before the own sibling arrived is stamped at the holder’s number', () => {
    const x = client({ floors: { v: 2 } });
    const frontier = x.sync.captureFrontier();
    x.sync.hydrate({
      root: { v: 'own' },
      registers: [
        { path: ['v'], siblings: [sib('me', 5, 7, 'own')], water: {} },
      ],
      wm: {},
    });
    x.sync.commitScope(frontier, () => x.s.set({ v: 'scoped' }));
    const env = x.out.at(-1);
    expect(opAt(env, 'v')?.cites).toEqual([]);
    expect(epochAt(env, 'v')).toBe(2);
    x.sync.destroy();
  });

  it('live siblings above the holder’s number decide, plain and bumped', () => {
    const x = client({ floors: { v: 1 } });
    x.sync.receive(envOf([setOp(['v'], 'p', 5)], 'peer', 10));
    expect(epochAt(x.write({ v: 'a', n: { x: 'i' } }), 'v')).toBe(5);
    x.sync.override(() => x.s.set({ v: 'b', n: { x: 'i' } }));
    expect(epochAt(x.out.at(-1), 'v')).toBe(6);
    x.sync.destroy();
  });

  it('is asked at every stamp, never cached', () => {
    const x = client({ floors: { v: 1 } });
    expect(epochAt(x.write({ v: 'a', n: { x: 'i' } }), 'v')).toBe(1);
    x.floor.set('v', 4);
    expect(epochAt(x.write({ v: 'b', n: { x: 'i' } }), 'v')).toBe(4);
    x.floor.set('v', 0);
    x.sync.hydrate({ root: { v: 'b' }, registers: [], wm: {} }, []);
    expect(epochAt(x.write({ v: 'c' }), 'v')).toBe(0);
    x.sync.destroy();
  });

  it('the instance keeps no floors: local bumps, a load of an own sibling, restored floors, an adopt', () => {
    const x = client({ floors: {}, instance: 'g1' });
    x.sync.restore([], undefined, [{ path: ['v'], epoch: 9 }]);
    expect(x.sync.floors()).toEqual([]);
    x.sync.override(() => x.s.set({ v: 'a', n: { x: 'i' } }));
    expect(epochAt(x.out.at(-1), 'v')).toBe(1);
    expect(x.sync.floors()).toEqual([]);
    x.sync.hydrate(
      {
        root: { v: 'a', w: 'own' },
        registers: [{ path: ['w'], siblings: [sib('me', 50, 3)], water: {} }],
        wm: {},
      },
      [],
    );
    expect(x.sync.floors()).toEqual([]);
    x.sync.adopt('g2');
    expect(x.sync.floors()).toEqual([]);
    x.floor.set('u', 6);
    x.sync.emitOps([{ kind: 'set', path: ['u'], next: 1 }]);
    expect(epochAt(x.out.at(-1), 'u')).toBe(6);
    x.sync.destroy();
  });
});

describe('opSync without an emissionFloor: the floors are its own, as before', () => {
  it('a bump, a load of an own sibling and restored floors raise floors(); an adopt to another instance drops them', () => {
    const x = client({ instance: 'g1' });
    x.sync.restore([], undefined, [{ path: ['u'], epoch: 9 }]);
    x.sync.override(() => x.s.set({ v: 'a', n: { x: 'i' } }));
    x.sync.hydrate(
      {
        root: { v: 'a', w: 'own' },
        registers: [{ path: ['w'], siblings: [sib('me', 50, 3)], water: {} }],
        wm: {},
      },
      [],
    );
    const byPath = (f: readonly { path: Path; epoch: number }[]) =>
      Object.fromEntries(f.map((e) => [e.path.join('.'), e.epoch]));
    expect(byPath(x.sync.floors())).toEqual({ u: 9, v: 1, w: 3 });
    expect(epochAt(x.write({ v: 'b', w: 'own' }), 'v')).toBe(1);
    x.sync.adopt('g2');
    expect(x.sync.floors()).toEqual([]);
    x.sync.destroy();
  });

  it('a generated clear and a scoped write are stamped from the own floors', () => {
    const x = client();
    x.sync.restore([], undefined, [
      { path: ['n', 'x'], epoch: 4 },
      { path: ['v'], epoch: 2 },
    ]);
    x.sync.receive(envOf([setOp(['n', 'x'], 'p')], 'peer', 10));
    x.sync.emitOps([{ kind: 'set', path: ['n'], next: { y: '1' } }]);
    expect(epochAt(x.out.at(-1), 'n.x')).toBe(4);
    const frontier = x.sync.captureFrontier();
    x.sync.commitScope(frontier, () => x.s.set({ v: 'scoped', n: { y: '1' } }));
    expect(epochAt(x.out.at(-1), 'v')).toBe(2);
    x.sync.destroy();
  });
});

describe('opSync.restore continues a writer without announcing it', () => {
  const own = (version: number, v: string, p: number): OpEnvelope => ({
    ...envOf([setOp(['v'], v)], 'me', p, version),
    writer: 'w-me',
  });

  it.each([
    ['without a holder', undefined],
    ['with a holder', {}],
  ])(
    '%s: a subscriber receives nothing, and the store shows the restored writes',
    (_d, floors) => {
      const x = client({ floors });
      x.sync.restore([own(1, 'a', 5), own(2, 'b', 6)], 2);
      expect(x.out).toEqual([]);
      expect(x.s().v).toBe('b');
      x.sync.destroy();
    },
  );

  it('the next version is above the high-water, with a tail and with none', () => {
    const withTail = client();
    withTail.sync.restore([own(1, 'a', 5), own(2, 'b', 6)], 5);
    expect(withTail.write({ v: 'c' })?.version).toBe(6);
    withTail.sync.destroy();

    const none = client({ floors: {} });
    none.sync.restore([], 5);
    expect(none.write({ v: 'c' })?.version).toBe(6);
    none.sync.destroy();
  });

  it('the next stamp is above the clock argument and above every restored stamp, with the wall clock behind them', () => {
    const above = (h: Hlc | undefined, p: number) =>
      h !== undefined && compareHlc(h, { p, l: 0 }) > 0;

    const byClock = client({ wall: 1 });
    byClock.sync.restore([own(1, 'a', 50)], 1, undefined, { p: 100, l: 0 });
    expect(above(byClock.write({ v: 'c' })?.hlc, 100)).toBe(true);
    byClock.sync.destroy();

    const byTail = client({ wall: 1 });
    byTail.sync.restore([own(1, 'a', 500), own(2, 'b', 20)], 2, undefined, {
      p: 100,
      l: 0,
    });
    expect(above(byTail.write({ v: 'c' })?.hlc, 500)).toBe(true);
    byTail.sync.destroy();
  });

  it('a held edit: committed in a scope captured before restore, it cites nothing and takes the holder’s number', () => {
    const x = client({ floors: { v: 1 } });
    const frontier = x.sync.captureFrontier();
    x.sync.restore([{ ...own(1, 'a', 5), ops: [setOp(['v'], 'a', 3)] }], 1);
    x.sync.commitScope(frontier, () => x.s.set({ v: 'held', n: { x: 'i' } }));
    expect(x.out).toHaveLength(1);
    const env = x.out[0];
    expect(env.version).toBe(2);
    expect(opAt(env, 'v')?.cites).toEqual([]);
    expect(epochAt(env, 'v')).toBe(1);
    x.sync.destroy();
  });
});

describe('opSync.seed mints one seed envelope of the store as it stands', () => {
  type Ctx = ReturnType<typeof client>;
  const prepare = (x: Ctx) => {
    x.sync.receive(envOf([setOp(['n', 'x'], 'p', 2)], 'peer', 10));
    x.sync.receive(envOf([setOp([], { v: 'root' }, 4)], 'peer', 11, 2));
    x.sync.override(() => x.s.set({ ...x.s(), v: 'bumped' }));
    x.s.set({ ...x.s(), w: 'pending' });
  };
  const around: [string, (x: Ctx, fn: () => void) => void][] = [
    ['plainly', (_x, fn) => fn()],
    ['inside override', (x, fn) => x.sync.override(fn)],
    ['inside a scope', (x, fn) => x.sync.commitScope({ seq: 0 }, fn)],
  ];

  it.each(around)(
    '%s: the shape, whatever the registers and floors held',
    (_d, wrap) => {
      const x = client({ instance: 'g1' });
      prepare(x);
      const before = x.out.length;
      wrap(x, () => x.sync.seed());
      const minted = x.out.slice(before);
      const seed = minted.at(-1) as OpEnvelope;
      const prev = minted.length > 1 ? minted.at(-2) : x.out[before - 1];
      expect(minted.slice(0, -1).every((e) => e.seed === undefined)).toBe(true);
      expect(seed.seed).toBe(true);
      expect(seed.ops).toEqual([
        { kind: 'set', path: [], next: x.s(), cites: [], epoch: 0 },
      ]);
      expect(x.s().w).toBe('pending');
      expect(seed.version).toBe((prev?.version ?? 0) + 1);
      expect(compareHlc(seed.hlc, prev?.hlc ?? { p: 0, l: 0 })).toBeGreaterThan(
        0,
      );
      expect(compareHlc(seed.hlc, { p: 11, l: 0 })).toBeGreaterThan(0);
      expect(seed).toMatchObject({
        proto: OP_PROTO_VERSION,
        instance: 'g1',
        origin: 'me',
        writer: 'w-me',
        policyVersion: 3,
      });
      expect(validateEnvelope(seed)).toBeNull();
      expect(x.sync.floors()).toEqual([]);
      expect(x.sync.liveUnder([])).toEqual([
        {
          path: [],
          siblings: [
            expect.objectContaining({ origin: 'me', hlc: seed.hlc, epoch: 0 }),
          ],
        },
      ]);
      x.sync.destroy();
    },
  );

  it('with a holder: the holder is not asked, and the seed is still at epoch 0', () => {
    const x = client({ floors: { '': 7, v: 7 } });
    x.sync.receive(envOf([setOp(['v'], 'p', 2)], 'peer', 10));
    x.calls.length = 0;
    x.sync.seed();
    expect(x.calls).toEqual([]);
    expect(x.out.at(-1)?.ops).toEqual([
      { kind: 'set', path: [], next: x.s(), cites: [], epoch: 0 },
    ]);
    x.sync.destroy();
  });

  it('the next root write cites the seed, and nothing older', () => {
    const x = client();
    prepare(x);
    x.sync.seed();
    const seed = x.out.at(-1) as OpEnvelope;
    x.sync.emitOps([{ kind: 'set', path: [], next: { v: 'after' } }]);
    const next = x.out.at(-1);
    expect(next?.ops).toHaveLength(1);
    expect(opAt(next, '')?.cites).toEqual([{ origin: 'me', hlc: seed.hlc }]);
    expect(next?.version).toBe(seed.version + 1);
    x.sync.destroy();
  });

  it('a hydrate with no pending argument after a seed replays no envelope from before it', () => {
    const x = client();
    x.write({ v: 'init', w: 'old', n: { x: 'i' } });
    x.sync.seed();
    const seed = x.out.at(-1) as OpEnvelope;
    x.sync.hydrate({
      root: { v: 'room' },
      registers: [],
      wm: {},
    } as OpSyncCheckpoint<S>);
    expect(x.sync.liveAt(['w'])).toEqual([]);
    expect(x.sync.liveAt([]).map((s) => s.hlc)).toEqual([seed.hlc]);
    x.sync.destroy();
  });
});

describe('ownEpochs reads the epochs a checkpoint shows of one origin', () => {
  const reg = (path: Path, ...siblings: SyncSibling[]): RegisterCheckpoint => ({
    path,
    siblings,
    water: {},
  });

  it('own siblings at several depths, epoch 0 left out, another origin ignored', () => {
    expect(
      ownEpochs(
        [
          reg([], sib('me', 1, 2)),
          reg(['a'], sib('me', 2, 0), sib('peer', 3, 9)),
          reg(['a', 'b', 0], sib('peer', 4, 1), sib('me', 5, 3)),
          reg(['c'], sib('peer', 6, 5)),
        ],
        'me',
      ),
    ).toEqual([
      { path: [], epoch: 2 },
      { path: ['a', 'b', 0], epoch: 3 },
    ]);
  });

  it('none: no registers, or no sibling of that origin', () => {
    expect(ownEpochs([], 'me')).toEqual([]);
    expect(ownEpochs([reg(['a'], sib('peer', 1, 4))], 'me')).toEqual([]);
  });

  it('reads a real snapshot', () => {
    const x = client();
    x.sync.receive(envOf([setOp(['n', 'x'], 'p', 2)], 'peer', 10));
    x.sync.override(() => x.s.set({ v: 'bumped', n: { x: 'p' } }));
    x.write({ v: 'bumped', w: 'plain', n: { x: 'p' } });
    expect(ownEpochs(x.sync.snapshot().registers, 'me')).toEqual([
      { path: ['v'], epoch: 1 },
    ]);
    expect(ownEpochs(x.sync.snapshot().registers, 'peer')).toEqual([
      { path: ['n', 'x'], epoch: 2 },
    ]);
    x.sync.destroy();
  });
});

function bare(holder?: (path: Path) => number, origin = 'me') {
  return TestBed.runInInjectionContext(() => {
    const s = signal<S>({ v: 'init' });
    const rejected: string[] = [];
    const sync = opSync(s, {
      writer: 'w-' + origin,
      origin,
      instance: 'g',
      clock: createHlcClock(() => 1),
      ...(holder ? { emissionFloor: holder } : {}),
      onReject: (_e, reason) => rejected.push(reason),
    });
    const out: OpEnvelope[] = [];
    sync.subscribe((e) => out.push(e));
    return { s, sync, out, rejected };
  });
}

describe('opSync with an emissionFloor: a number that is not an epoch never reaches an envelope', () => {
  it.each([
    ['negative', -1],
    ['not a number', Number.NaN],
    ['infinite', Number.POSITIVE_INFINITY],
  ])(
    'a holder number that is %s throws from the write, and nothing is emitted',
    (_d, n) => {
      const x = bare(() => n);
      x.s.set({ v: 'a' });
      expect(() => x.sync.flush()).toThrow(TypeError);
      expect(x.out).toEqual([]);
      x.sync.destroy();
    },
  );

  it.each([
    ['a whole number', 2, 2],
    ['a fraction', 1.5, 2],
    ['past the last safe integer', 2 ** 60, Number.MAX_SAFE_INTEGER],
  ])(
    'a holder number that is %s is the floor: %s goes out as %s',
    (_d, n, epoch) => {
      const x = bare(() => n);
      x.s.set({ v: 'a' });
      x.sync.flush();
      expect(x.out.map((e) => [validateEnvelope(e), e.ops[0].epoch])).toEqual([
        [null, epoch],
      ]);
      x.sync.destroy();
    },
  );
});

describe('opSync.restore: where the high-water goes', () => {
  const tailOf = (proto: number): OpEnvelope =>
    ({
      proto,
      instance: 'g',
      origin: 'old',
      writer: 'w-old',
      version: 2,
      hlc: { p: 5, l: 0 },
      policyVersion: 0,
      ops: [{ kind: 'set', path: ['v'], next: 'o', cites: [], epoch: 0 }],
    }) as OpEnvelope;

  it('with a tail of another origin it raises that origin, not its own', () => {
    const x = bare();
    x.sync.restore([tailOf(OP_PROTO_VERSION)], 5);
    expect(x.sync.watermark()).toEqual({ old: 5 });
    x.sync.destroy();
  });

  it('with every envelope dropped by the protocol filter it raises its own origin, as with none given', () => {
    const x = bare(() => 0);
    x.sync.restore([tailOf(OP_PROTO_VERSION - 1)], 9);
    expect({ wm: x.sync.watermark(), rejected: x.rejected.length }).toEqual({
      wm: { me: 9 },
      rejected: 1,
    });
    x.sync.destroy();
  });
});

describe('opSync.seed with a drain owed', () => {
  it('the older write still waiting goes out first, then the seed', () => {
    const x = bare();
    x.s.set({ v: 'local' });
    x.sync.receive({
      proto: OP_PROTO_VERSION,
      instance: 'g',
      origin: 'peer',
      writer: 'w-peer',
      version: 1,
      hlc: { p: 10, l: 0 },
      policyVersion: 0,
      ops: [{ kind: 'set', path: ['w'], next: 'p', cites: [], epoch: 0 }],
    });
    const deferred = x.out.length;
    x.sync.seed();
    x.sync.flush();
    expect({
      deferred,
      kinds: x.out.map((e) => (e.seed ? 'seed' : 'write')),
      versions: x.out.map((e) => e.version),
    }).toEqual({ deferred: 0, kinds: ['write', 'seed'], versions: [1, 2] });
    x.sync.destroy();
  });
});
