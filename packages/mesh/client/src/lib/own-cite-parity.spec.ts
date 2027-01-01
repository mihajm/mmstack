import {
  createRegisterStore,
  MESH_PROTO_VERSION,
  validateEnvelope as relayValidate,
  type Dot,
  type OpEnvelope,
  type RegisterCheckpoint,
  type SyncOp,
} from '@mmstack/mesh-protocol';
import {
  createConvergingApply,
  OP_PROTO_VERSION,
  validateEnvelope as clientValidate,
} from '@mmstack/primitives/core';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

// Cross-twin parity, first for the own-cite rule, then for the stamps of an array. The envelopes of
// the first carry own cites below, equal to and above their stamp, foreign cites and some shape
// faults. The two validators must agree on every envelope, and on every set both accept, the client
// fold and the relay register must hold the same siblings, the same watermarks and the same live dots
// at every path. Liveness and the canonical form below are written by this suite and read only the
// plain checkpoint records.

type Hlc = { readonly p: number; readonly l: number };
const ORIGINS = ['A', 'B', 'C'] as const;
const PATHS = ['x', 'y', 'z'] as const;

const gt = (a: Hlc, b: Hlc): boolean => a.p > b.p || (a.p === b.p && a.l > b.l);
const canonValue = (x: unknown): string => {
  if (x === undefined) return 'U';
  if (x === null || typeof x !== 'object') return JSON.stringify(x);
  if (Array.isArray(x)) return `[${x.map(canonValue).join(',')}]`;
  const o = x as Record<string, unknown>;
  return `{${Object.keys(o)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonValue(o[k])}`)
    .join(',')}}`;
};
const stamp = (h: Hlc) => `${h.p}.${h.l}`;

function view(regs: readonly RegisterCheckpoint[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of regs) {
    if (!r.siblings.length && !Object.keys(r.water).length) continue;
    const sibs = [...r.siblings]
      .sort((a, b) => (a.origin < b.origin ? -1 : a.origin > b.origin ? 1 : 0))
      .map(
        (s) => `${s.origin}@${stamp(s.hlc)}:${s.kind}:${canonValue(s.value)}`,
      );
    const water = Object.keys(r.water)
      .sort()
      .map((o) => `${o}<=${stamp(r.water[o])}`);
    const live = r.siblings
      .filter((s) => !r.water[s.origin] || gt(s.hlc, r.water[s.origin]))
      .map((s) => `${s.origin}@${stamp(s.hlc)}`)
      .sort();
    out[r.path.map(String).join('/')] =
      `sibs[${sibs}] water[${water}] live[${live}]`;
  }
  return out;
}

const hlcArb: fc.Arbitrary<Hlc> = fc.record({
  p: fc.integer({ min: 1, max: 4 }),
  l: fc.integer({ min: 0, max: 2 }),
});
type Rel = 'below' | 'equal' | 'above' | 'foreign';
const relCite = (
  origin: string,
  h: Hlc,
  rel: Rel,
  d: number,
  foreign: string,
): Dot =>
  rel === 'foreign'
    ? { origin: foreign, hlc: { p: h.p + d - 1, l: d } }
    : rel === 'equal'
      ? { origin, hlc: h }
      : rel === 'above'
        ? { origin, hlc: d % 2 ? { p: h.p + d, l: 0 } : { p: h.p, l: h.l + d } }
        : { origin, hlc: { p: h.p - 1, l: h.l + d } };
type Fault = 'none' | 'none2' | 'none3' | 'kind' | 'badCite' | 'dupPath';

const envArb: fc.Arbitrary<OpEnvelope> = fc
  .record({
    origin: fc.constantFrom(...ORIGINS),
    hlc: hlcArb,
    version: fc.integer({ min: 1, max: 3 }),
    paths: fc.uniqueArray(fc.constantFrom(...PATHS), {
      minLength: 1,
      maxLength: 3,
    }),
    cites: fc.array(
      fc.record({
        at: fc.nat(),
        rel: fc.constantFrom<Rel>('below', 'equal', 'above', 'foreign'),
        d: fc.integer({ min: 1, max: 3 }),
        foreign: fc.constantFrom(...ORIGINS),
      }),
      { maxLength: 4 },
    ),
    kinds: fc.array(
      fc.constantFrom('set' as const, 'delete' as const, 'clear' as const),
      { minLength: 3, maxLength: 3 },
    ),
    fault: fc.constantFrom<Fault>(
      'none',
      'none2',
      'none3',
      'kind',
      'badCite',
      'dupPath',
    ),
    v: fc.integer({ min: 0, max: 9 }),
  })
  .map(({ origin, hlc, version, paths, cites, kinds, fault, v }) => {
    const ops = paths.map((p, i) => {
      const own = cites
        .filter((c) => c.at % paths.length === i)
        .map((c) => relCite(origin, hlc, c.rel, c.d, c.foreign));
      const kind = kinds[i];
      return (
        kind === 'set'
          ? { kind, path: [p], next: v, cites: own, epoch: 0 }
          : { kind, path: [p], cites: own, epoch: 0 }
      ) as SyncOp;
    });
    if (fault === 'kind')
      ops.push({
        kind: 'move',
        path: ['w'],
        cites: [],
        epoch: 0,
      } as unknown as SyncOp);
    if (fault === 'badCite')
      ops[0] = {
        ...ops[0],
        cites: [...(ops[0].cites ?? []), { origin: '', hlc }],
      } as SyncOp;
    if (fault === 'dupPath') ops.push({ ...ops[0] });
    return {
      proto: MESH_PROTO_VERSION,
      instance: 'g',
      origin,
      writer: `w${origin}`,
      version,
      hlc,
      policyVersion: 0,
      ops,
    } as OpEnvelope;
  });

const verdictOf = (v: (e: never) => string | null, e: OpEnvelope) =>
  v(e as never);

describe('own-cite parity between the client and relay twins', () => {
  it('both validators return the same verdict on every envelope', () => {
    fc.assert(
      fc.property(envArb, (e) => {
        expect(verdictOf(clientValidate, e)).toBe(verdictOf(relayValidate, e));
      }),
      { numRuns: 3000 },
    );
  });

  it('on every dot-unique set both accept, both folds hold the same siblings, watermarks and live dots, in any order', () => {
    fc.assert(
      fc.property(
        fc.array(envArb, { minLength: 1, maxLength: 8 }),
        fc.integer(),
        (all, seed) => {
          const dots = new Set<string>();
          const unique = all.filter((e) => {
            const d = `${e.origin}@${stamp(e.hlc)}`;
            return dots.has(d) ? false : (dots.add(d), true);
          });
          const accepted = unique.filter(
            (e) =>
              verdictOf(clientValidate, e) === null &&
              verdictOf(relayValidate, e) === null,
          );
          let s = seed >>> 0 || 1;
          const rnd = () => ((s = (s * 1103515245 + 12345) >>> 0), s / 2 ** 32);
          const orders = [
            accepted,
            [...accepted].reverse(),
            [...accepted, ...accepted.filter(() => rnd() < 0.5)].sort(
              () => rnd() - 0.5,
            ),
          ];
          const views = orders.flatMap((order) => {
            const client = createConvergingApply();
            const relay = createRegisterStore();
            for (const e of order) {
              client.ingest(e as never);
              relay.ingest(e);
            }
            return [
              view(client.checkpoint() as RegisterCheckpoint[]),
              view(relay.checkpoint()),
            ];
          });
          for (const v of views.slice(1)) expect(v).toEqual(views[0]);
        },
      ),
      { numRuns: 1000 },
    );
  });

  it('the generator reaches every verdict class the rule touches', () => {
    const seen = new Set<string>();
    fc.assert(
      fc.property(envArb, (e) => {
        const ownRel = e.ops.flatMap((o) =>
          (o.cites ?? [])
            .filter((c) => c.origin === e.origin)
            .map((c) =>
              gt(c.hlc, e.hlc) ? 'above' : gt(e.hlc, c.hlc) ? 'below' : 'equal',
            ),
        );
        for (const r of ownRel)
          seen.add(`${r}:${String(verdictOf(relayValidate, e))}`);
      }),
      { numRuns: 2000, seed: 16 },
    );
    expect(seen.has('equal:null')).toBe(true);
    expect(seen.has('below:null')).toBe(true);
    expect([...seen].some((k) => k.startsWith('above:'))).toBe(true);
  });

  it('the envelope protocol version and the mesh protocol version are the same number', () => {
    expect(OP_PROTO_VERSION).toBe(MESH_PROTO_VERSION);
  });
});

// The stamps of an array: a well-formed frame, then up to three faults anywhere in it. The faults
// know nothing of the rules, so each reason must be met by chance often enough to count.

const JUNK: readonly unknown[] = [
  undefined,
  null,
  true,
  0,
  -0,
  -1,
  1,
  2,
  1.5,
  NaN,
  Infinity,
  2 ** 53,
  '',
  '0',
  'a',
  'A',
  'x\u0001',
  '__proto__',
  'constructor',
  'length',
  [],
  [[]],
  [[], []],
  [null],
  [[null]],
  [[[]]],
  Object.assign(new Array(2), { 1: 1 }),
  [0, 1, 0],
  [0, 9, 9],
  [0, 0, 0, 1],
  [0, 'a', 'a'],
  {},
  { length: 1, 0: 'A' },
  JSON.parse('{"__proto__":{"base":"n"}}'),
  Object.create({ base: 'n' }),
  Object.assign(Object.create(null), { base: 'n' }),
  new (class Plain {
    readonly base = 'n';
  })(),
  new Map(),
  () => 0,
  new Array(3),
];

const rowArb: fc.Arbitrary<unknown> = fc.oneof(
  {
    weight: 5,
    arbitrary: fc.constant({ a: { b: { c: 1 } }, d: [1], e: null }),
  },
  {
    weight: 2,
    arbitrary: fc.constant(
      JSON.parse('{"__proto__":{"a":1},"constructor":{"a":1},"":{"a":1}}'),
    ),
  },
  {
    weight: 1,
    arbitrary: fc.constantFrom<unknown>(1, 'a', null, [1, { a: 1 }]),
  },
);

const placesOf = (rows: readonly unknown[]): (string | number)[][] => {
  const out: (string | number)[][] = [[]];
  const walk = (v: unknown, at: (string | number)[]): void => {
    out.push(at);
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return;
    for (const k of Object.keys(v)) walk((v as never)[k], [...at, k]);
    out.push([...at, 'gone']);
  };
  rows.forEach((row, i) => walk(row, [i]));
  return out;
};

/** The holders of every value within `v`, so that a fault can land on any of them. */
const slotsOf = (v: unknown): [Record<string, unknown>, string][] =>
  v === null || typeof v !== 'object'
    ? []
    : Object.keys(v).flatMap((k) => [
        [v as Record<string, unknown>, k] as [Record<string, unknown>, string],
        ...slotsOf((v as Record<string, unknown>)[k]),
      ]);

/** A copy all the way down, prototypes kept, so that no fault lands on a value another frame holds. */
const copyOf = (v: unknown): unknown => {
  if (v === null || typeof v !== 'object') return v;
  const out = Array.isArray(v)
    ? new Array(v.length)
    : Object.create(Object.getPrototypeOf(v));
  for (const k of Object.keys(v))
    Object.defineProperty(out, k, {
      value: copyOf((v as Record<string, unknown>)[k]),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  return out;
};

type Hit = {
  readonly how: 'put' | 'drop' | 'twice' | 'swap' | 'add' | 'more';
  readonly at: number;
  readonly to: number;
  readonly junk: unknown;
};
const hitArb: fc.Arbitrary<Hit> = fc.record({
  how: fc.constantFrom('put', 'drop', 'twice', 'swap', 'add', 'more', 'more'),
  at: fc.nat(),
  to: fc.nat(),
  junk: fc.constantFrom(...JUNK),
});
const hit = (box: { st: unknown }, { how, at, to, junk }: Hit): void => {
  const slots = slotsOf(box);
  if (!slots.length) return;
  const [holder, key] = slots[at % slots.length];
  const [other, otherKey] = slots[to % slots.length];
  if (how === 'more') {
    if (typeof holder[key] === 'number') holder[key] += 1 + (to % 3);
  } else if (how === 'put') holder[key] = copyOf(junk);
  else if (how === 'drop') delete holder[key];
  else if (how === 'swap') holder[key] = copyOf(other[otherKey]);
  else if (how === 'add' && holder[key] && typeof holder[key] === 'object')
    (holder[key] as Record<string, unknown>)[
      Array.isArray(holder[key])
        ? String((holder[key] as unknown[]).length)
        : 'extra'
    ] = copyOf(junk);
  else if (how === 'twice' && Array.isArray(holder))
    holder.push(copyOf(holder[key as never]));
};
const stampedArb: fc.Arbitrary<OpEnvelope> = fc
  .record({
    kind: fc.constantFrom('set', 'set', 'set', 'set', 'delete', 'clear'),
    next: fc.oneof(
      { weight: 9, arbitrary: fc.constant('rows') },
      { weight: 1, arbitrary: fc.constantFrom(1, 'ab', null, { 0: 1 }) },
    ),
    rows: fc.array(rowArb, { maxLength: 3 }),
    hlc: hlcArb,
    epoch: fc.integer({ min: 0, max: 2 }),
    origins: fc.uniqueArray(
      fc.constantFrom('A', 'B', 'C', '__proto__', 'constructor'),
      { maxLength: 4 },
    ),
    dots: fc.array(
      fc.record({
        o: fc.nat(),
        p: fc.integer({ min: 0, max: 3 }),
        l: fc.integer({ min: 0, max: 2 }),
        e: fc.option(fc.integer({ min: 0, max: 2 })),
      }),
      { maxLength: 3 },
    ),
    places: fc.array(fc.record({ at: fc.nat(), by: fc.nat() }), {
      maxLength: 6,
    }),
    seen: fc.array(
      fc.record({
        o: fc.nat(),
        l: fc.nat({ max: 2 }),
        lived: fc.option(fc.integer({ min: 0, max: 3 })),
      }),
      { maxLength: 3 },
    ),
    hits: fc.array(hitArb, { maxLength: 3 }),
    badCite: fc.nat({ max: 20 }),
    twice: fc.nat({ max: 20 }),
  })
  .map((c) => {
    const isList = c.kind === 'set' && c.next === 'rows';
    const spots = placesOf(c.rows);
    const names = new Set<string>();
    const dots = c.dots
      .filter(() => c.origins.length > 0)
      .map(({ o, p, l, e }) => {
        const dot = [o % c.origins.length, Math.min(p, c.hlc.p - 1), l];
        return e === null ? dot : [...dot, Math.min(e, c.epoch)];
      })
      .filter((d) => {
        const name = d.slice(0, 3).join();
        return !names.has(name) && names.add(name);
      });
    const places: (string | number)[][][] = [[], ...dots.map(() => [])];
    const taken = new Set<string>();
    for (const { at, by } of c.places) {
      const place = spots[at % spots.length];
      if (taken.has(JSON.stringify(place))) continue;
      taken.add(JSON.stringify(place));
      places[by % places.length].push([...place]);
    }
    const told = new Set<number>();
    const seen = c.seen
      .filter(() => c.origins.length > 0)
      .map(({ o, l, lived }) => [
        o % c.origins.length,
        c.hlc.p - 1,
        l,
        ...(lived === null ? [] : [lived]),
      ])
      .filter(([o]) => !told.has(o) && told.add(o));
    const met = { origins: [...c.origins], seen };
    const box: { st: unknown } = {
      st: isList ? { base: 'n', ...met, dots, places } : met,
    };
    for (const h of c.hits) hit(box, h);
    const op = {
      kind: c.kind,
      path: ['x'],
      ...(c.kind === 'set' ? { next: isList ? c.rows : c.next } : {}),
      cites: c.badCite === 0 ? [{}] : [],
      epoch: c.epoch,
      ...box,
    } as unknown as SyncOp;
    // the fault is in the second op at the path, so the order of the last two checks shows
    const clean = { kind: 'set', path: ['x'], next: 1, cites: [], epoch: 0 };
    return {
      proto: MESH_PROTO_VERSION,
      instance: 'g',
      origin: 'A',
      writer: 'wA',
      version: 1,
      hlc: c.hlc,
      policyVersion: 0,
      ops: c.twice === 0 ? [clean, op] : [op],
    } as OpEnvelope;
  });

describe('array stamp parity between the client and relay twins', () => {
  const both = (e: OpEnvelope): string | null => {
    const client = verdictOf(clientValidate, e);
    expect(client).toBe(verdictOf(relayValidate, e));
    return client;
  };
  const wired = (e: OpEnvelope): OpEnvelope => JSON.parse(JSON.stringify(e));

  it('both give one answer to every frame, in process and after JSON, and the frames reach every reason', () => {
    const met = new Map<string | null, number>();
    fc.assert(
      fc.property(stampedArb, (e) => {
        for (const given of [e, wired(e)]) {
          const verdict = both(given);
          met.set(verdict, (met.get(verdict) ?? 0) + 1);
        }
      }),
      { numRuns: 12_000, seed: 8 },
    );
    const rare = [
      null,
      'stamps',
      'stamps-shape',
      'stamps-origins',
      'stamps-dot',
      'stamps-epoch',
      'stamps-ahead',
      'stamps-seen',
      'stamps-place',
      'cites',
      'dup-path',
    ].filter((reason) => (met.get(reason) ?? 0) < 50);
    expect(rare).toEqual([]);
  });

  it('both give one answer to frames drawn anew each time', () => {
    fc.assert(
      fc.property(stampedArb, (e) => void both(e)),
      { numRuns: 3000 },
    );
  });

  it('both answer a frame with very many places, and one with very deep ones', () => {
    const many = Array.from({ length: 50_000 }, (_, i) => ({ i }));
    let deep: unknown = 1;
    const keys = Array.from({ length: 2000 }, () => 'k');
    for (const k of keys) deep = { [k]: deep };
    const frame = (next: unknown, places: unknown) =>
      ({
        proto: MESH_PROTO_VERSION,
        instance: 'g',
        origin: 'A',
        writer: 'wA',
        version: 1,
        hlc: { p: 1, l: 0 },
        policyVersion: 0,
        ops: [
          {
            kind: 'set',
            path: ['x'],
            next,
            cites: [],
            epoch: 0,
            st: { base: 'n', places },
          },
        ],
      }) as unknown as OpEnvelope;
    const each = many.map((_, i) => [i, 'i']);
    expect(both(frame(many, [each]))).toBeNull();
    expect(both(frame(many, [[...each, [0, 'i']]]))).toBe('stamps-place');
    expect(both(frame(many, [[...each, [50_000]]]))).toBe('stamps-place');
    expect(
      both(
        frame(
          many,
          Array.from({ length: 50_000 }, () => []),
        ),
      ),
    ).toBe('stamps-shape');
    expect(both(frame([deep], [[[0, ...keys]]]))).toBeNull();
    expect(both(frame([deep], [[[0, ...keys, 'k', 'k']]]))).toBe(
      'stamps-place',
    );
  });
});
