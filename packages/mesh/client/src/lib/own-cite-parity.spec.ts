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

// Cross-twin parity for the own-cite rule. The envelopes carry own cites below, equal to and above
// their stamp, foreign cites and some shape faults. The two validators must agree on every envelope,
// and on every set both accept, the client fold and the relay register must hold the same siblings,
// the same watermarks and the same live dots at every path. Liveness and the canonical form below
// are written by this suite and read only the plain checkpoint records.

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
