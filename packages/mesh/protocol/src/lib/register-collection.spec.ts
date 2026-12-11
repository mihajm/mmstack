import { describe, expect, it } from 'vitest';
import {
  createRegisterStore,
  registerIndexOf,
  type RegisterStore,
} from './register';
import {
  MESH_PROTO_VERSION,
  type Dot,
  type Hlc,
  type Key,
  type OpEnvelope,
  type SyncOp,
} from './wire';

const mulberry32 = (seed: number): (() => number) => {
  let a = (seed + 0x6d2b79f5) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const at = (p: number, l = 0): Hlc => ({ p, l });
const env = (origin: string, hlc: Hlc, ops: SyncOp[]): OpEnvelope => ({
  proto: MESH_PROTO_VERSION,
  instance: 'g',
  origin,
  writer: origin,
  version: 1,
  hlc,
  policyVersion: 0,
  ops,
});
const set = (path: Key[], next: unknown, cites: Dot[] = []): SyncOp => ({
  kind: 'set',
  path,
  next,
  cites,
  epoch: 0,
});

/** The same registers, indexed from nothing: what a full recount builds. */
const recounted = (store: RegisterStore): RegisterStore => {
  const twin = createRegisterStore();
  twin.load(store.checkpoint());
  return twin;
};

const PATHS: readonly Key[][] = [
  [],
  ['a'],
  ['a', 'x'],
  ['a', 'y'],
  ['a', 'x', 'k'],
  ['b'],
  ['b', 'x', 'k'],
  ['c'],
];
const ORIGINS = ['A', 'B', 'C', 'D'];

describe('RegisterStore: collecting only the registers a write touched', () => {
  it('collects at the named registers and leaves every other register as it was', () => {
    const s = createRegisterStore();
    s.ingest(env('A', at(1), [set(['x'], 'old x'), set(['y'], 'old y')]));
    s.ingest(
      env('B', at(2), [
        set(['x'], 'new x', [{ origin: 'A', hlc: at(1) }]),
        set(['y'], 'new y', [{ origin: 'A', hlc: at(1) }]),
      ]),
    );

    s.settle({ A: at(1), B: at(2) }, [['x']]);

    const x = s.checkpoint().find((r) => r.path[0] === 'x');
    const y = s.checkpoint().find((r) => r.path[0] === 'y');
    expect(x?.siblings.map((v) => v.value)).toEqual(['new x']);
    expect(x?.water).toEqual({});
    expect(y?.siblings.map((v) => v.value).sort()).toEqual(['new y', 'old y']);
    expect(y?.water).toEqual({ A: at(1) });
  });

  it('a register collected empty leaves no index entry behind, up to the root', () => {
    const s = createRegisterStore();
    s.ingest(env('C', at(1), [set(['b'], 'kept')]));
    // a cite that arrives before the write it cites: both writes at the register are superseded
    s.ingest(
      env('A', at(2), [
        {
          kind: 'clear',
          path: ['a', 'x', 'k'],
          cites: [{ origin: 'B', hlc: at(3) }],
          epoch: 0,
        },
      ]),
    );
    s.ingest(
      env('B', at(3), [set(['a', 'x', 'k'], 1, [{ origin: 'A', hlc: at(2) }])]),
    );
    expect(registerIndexOf(s)?.nodes).toHaveProperty(['a\u001fx']);

    s.settle({ A: at(2), B: at(3), C: at(1) }, [['a', 'x', 'k']]);

    expect(s.checkpoint().map((r) => r.path)).toEqual([['b']]);
    expect(Object.keys(registerIndexOf(s)?.nodes ?? {}).sort()).toEqual([
      '',
      'b',
    ]);
    expect(registerIndexOf(s)).toEqual(registerIndexOf(recounted(s)));
    expect(s.droppableTombstones()).toBe(recounted(s).droppableTombstones());
    expect(s.keptRegisters()).toBe(recounted(s).keptRegisters());
  });

  it('a random run: after every write and every collection the counters and the index equal a full recount', () => {
    let steps = 0;
    let removed = 0;
    for (let seed = 1; seed <= 150; seed++) {
      const rnd = mulberry32(seed);
      const pick = <T>(xs: readonly T[]): T =>
        xs[Math.floor(rnd() * xs.length)];
      const s = createRegisterStore();
      const last = new Map<string, Hlc>();
      const history = new Map<string, Dot[]>();
      let clock = 0;
      for (let step = 0; step < 60; step++) {
        const origin = pick(ORIGINS);
        const hlc = at(++clock, Math.floor(rnd() * 2));
        const ops: SyncOp[] = [];
        const touched: Key[][] = [];
        for (let n = 1 + Math.floor(rnd() * 3); n > 0; n--) {
          const path = pick(PATHS);
          const key = path.join('/');
          const cites: Dot[] = [];
          for (const live of s.siblings(path))
            if (rnd() < 0.7) cites.push({ origin: live.origin, hlc: live.hlc });
          const past = history.get(key) ?? [];
          if (past.length && rnd() < 0.3) cites.push(pick(past));
          // a cite ahead of the write it cites: the register holds a watermark before the value
          if (rnd() < 0.1)
            cites.push({ origin: pick(ORIGINS), hlc: at(clock + 2) });
          const r = rnd();
          ops.push(
            r < 0.55
              ? set(path, rnd() < 0.4 ? { x: { k: 1 }, y: 2 } : clock, cites)
              : r < 0.8
                ? { kind: 'delete', path, prev: undefined, cites, epoch: 0 }
                : { kind: 'clear', path, cites, epoch: 0 },
          );
          touched.push(path);
          history.set(key, [...past, { origin, hlc }]);
        }
        s.ingest(env(origin, hlc, ops));
        last.set(origin, hlc);
        const bound: Record<string, Hlc> = {};
        for (const [o, h] of last) if (rnd() < 0.85) bound[o] = h;
        const before = s.checkpoint().length;
        if (rnd() < 0.1) s.settle(bound);
        else s.settle(bound, rnd() < 0.2 ? [pick(PATHS), ...touched] : touched);
        removed += before - s.checkpoint().length;
        steps++;

        const twin = recounted(s);
        const where = `seed ${seed} step ${step}`;
        expect(registerIndexOf(s), where).toEqual(registerIndexOf(twin));
        expect(s.droppableTombstones(), where).toBe(twin.droppableTombstones());
        expect(s.keptRegisters(), where).toBe(twin.keptRegisters());
        for (const path of PATHS)
          expect(s.droppable(path), `${where} ${path.join('/')}`).toBe(
            twin.droppable(path),
          );
      }
    }
    expect(steps).toBe(150 * 60);
    // the run did collect registers whole, so a removal path was checked
    expect(removed).toBeGreaterThan(50);
  });
});
