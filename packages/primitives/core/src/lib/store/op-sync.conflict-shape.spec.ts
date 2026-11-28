import { describe, expect, it } from 'vitest';
import {
  createConvergingApply,
  isConflicted,
  isDeleted,
  OP_PROTO_VERSION,
  preserve,
  type Conflicted,
  type Dot,
  type MergeContext,
  type OpEnvelope,
  type SyncOp,
} from './op-sync';

const MARKER = { '~mmstackDeleted': true } as const;
const ctx: MergeContext = { path: ['v'] };

const env = (
  origin: string,
  p: number,
  ops: readonly SyncOp[],
): OpEnvelope => ({
  proto: OP_PROTO_VERSION,
  instance: 'g',
  origin,
  writer: origin,
  version: p,
  hlc: { p, l: 0 },
  policyVersion: 0,
  ops,
});

const setOp = (
  path: readonly string[],
  next: unknown,
  prev?: { readonly value: unknown },
  cites: readonly Dot[] = [],
): SyncOp =>
  ({
    kind: 'set',
    path: [...path],
    next,
    ...(prev ? { prev: prev.value } : {}),
    cites: [...cites],
    epoch: 0,
  }) as SyncOp;

const delOp = (path: readonly string[], prev: unknown): SyncOp => ({
  kind: 'delete',
  path: [...path],
  prev,
  cites: [],
  epoch: 0,
});

const roundTripJson = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

const permutations = <T>(xs: readonly T[]): T[][] =>
  xs.length <= 1
    ? [[...xs]]
    : xs.flatMap((x, i) =>
        permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((rest) => [
          x,
          ...rest,
        ]),
      );

const expectJsonSafe = (c: unknown) => {
  const viaJson = roundTripJson(c);
  const viaClone = structuredClone(c);
  expect(viaJson).toStrictEqual(c);
  expect(viaClone).toStrictEqual(c);
  expect(isConflicted(viaJson)).toBe(true);
  expect(isConflicted(viaClone)).toBe(true);
};

const expectFreshMarkers = (c: Conflicted) => {
  const markers = [...c.siblings, c.mine, c.theirs].filter(isDeleted);
  expect(new Set(markers).size).toBe(markers.length);
};

type Plan = {
  readonly deletes: readonly boolean[];
  readonly envs: readonly OpEnvelope[];
  readonly expected: readonly unknown[];
};

const planOf = (
  n: number,
  mask: number,
  runnerUpPrev: 'kept' | 'add',
): Plan => {
  const deletes = Array.from({ length: n }, (_, j) => (mask & (1 << j)) !== 0);
  const envs = deletes.map((del, j) => {
    const origin = `o${j}`;
    const p = n - j;
    if (del) return env(origin, p, [delOp(['v'], 'base')]);
    const prev =
      j === 1 && runnerUpPrev === 'add' ? undefined : { value: `base${j}` };
    return env(origin, p, [setOp(['v'], `v${j}`, prev)]);
  });
  const expected = deletes.map((del, j) => (del ? MARKER : `v${j}`));
  return { deletes, envs, expected };
};

const foldOf = (envs: readonly OpEnvelope[]) => {
  const conv = createConvergingApply({
    policies: [{ path: 'v', merge: preserve }],
  });
  for (const e of envs) conv.ingest(e);
  return { conv, v: (conv.materialize() as { v: unknown }).v };
};

const VALUE_KINDS: readonly (readonly [string, unknown])[] = [
  ['null', null],
  ['undefined', undefined],
  ['an empty object', {}],
  ['an empty array', []],
  ['a string', '~mmstackDeleted'],
  ['a number', 0],
  ['false', false],
  ['a conflict', preserve('a', 'b', 'c', ctx)],
  ['the brand set to false', { '~mmstackDeleted': false }],
  ['the brand set to the string "true"', { '~mmstackDeleted': 'true' }],
  ['the brand set to 1', { '~mmstackDeleted': 1 }],
  ['the brand set to undefined', { '~mmstackDeleted': undefined }],
];

describe('isDeleted', () => {
  it('is true for the marker, a JSON copy and a structured clone of it', () => {
    expect(isDeleted({ '~mmstackDeleted': true })).toBe(true);
    expect(isDeleted(roundTripJson(MARKER))).toBe(true);
    expect(isDeleted(structuredClone(MARKER))).toBe(true);
  });

  it.each(VALUE_KINDS)('is false for %s', (_name, value) => {
    expect(isDeleted(value)).toBe(false);
  });

  it('is false for a conflict holding a deleted option', () => {
    const c = preserve(undefined, undefined, 'b', ctx);
    expect(isConflicted(c)).toBe(true);
    expect(isDeleted(c)).toBe(false);
  });
});

describe('preserve (two-sided merge): the conflict shape', () => {
  const cases: readonly (readonly [string, unknown, unknown, unknown])[] = [
    ['no delete', 'base', 'm', 't'],
    ['mine deleted', 'base', undefined, 't'],
    ['theirs deleted', 'base', 'm', undefined],
    ['both deleted', 'base', undefined, undefined],
    ['no ancestor', undefined, 'm', 't'],
    ['no ancestor, mine deleted', undefined, undefined, 't'],
    ['no ancestor, theirs deleted', undefined, 'm', undefined],
    ['no ancestor, both deleted', undefined, undefined, undefined],
  ];

  it.each(cases)('%s', (_name, ancestor, mine, theirs) => {
    const c = preserve(ancestor, mine, theirs, ctx) as Conflicted;
    const opt = (v: unknown) => (v === undefined ? MARKER : v);
    expect(isConflicted(c)).toBe(true);
    expect(c.siblings).toStrictEqual([opt(mine), opt(theirs)]);
    expect(c.mine).toStrictEqual(opt(mine));
    expect(c.theirs).toStrictEqual(opt(theirs));
    expect(isDeleted(c.mine)).toBe(mine === undefined);
    expect(isDeleted(c.theirs)).toBe(theirs === undefined);
    expect(isDeleted(c.siblings[0])).toBe(mine === undefined);
    expect(isDeleted(c.siblings[1])).toBe(theirs === undefined);
    expect('ancestor' in c).toBe(ancestor !== undefined);
    if (ancestor !== undefined) expect(c.ancestor).toBe(ancestor);
    expect(Object.values(c)).not.toContain(undefined);
    expect(c.siblings).not.toContain(undefined);
    expectFreshMarkers(c);
    expectJsonSafe(c);
  });

  it('keeps a null ancestor and null options (null is a value, not a delete)', () => {
    const c = preserve(null, null, undefined, ctx) as Conflicted;
    expect('ancestor' in c).toBe(true);
    expect(c.ancestor).toBeNull();
    expect(c.mine).toBeNull();
    expect(isDeleted(c.mine)).toBe(false);
    expect(isDeleted(c.theirs)).toBe(true);
    expectJsonSafe(c);
  });

  it('gives each call its own markers', () => {
    const a = preserve(undefined, undefined, undefined, ctx) as Conflicted;
    const b = preserve(undefined, undefined, undefined, ctx) as Conflicted;
    expect(a.mine).not.toBe(b.mine);
    expect(a).toStrictEqual(b);
  });
});

describe('preserve (register fold): the conflict shape', () => {
  for (const n of [2, 3, 4]) {
    for (let mask = 0; mask < 1 << n; mask++) {
      for (const runnerUpPrev of ['kept', 'add'] as const) {
        const { deletes, envs, expected } = planOf(n, mask, runnerUpPrev);
        const label = deletes.map((d, j) => (d ? 'D' : `v${j}`)).join(',');
        it(`${n} siblings [${label}], runner-up prev ${runnerUpPrev}`, () => {
          const { v } = foldOf(envs);
          expect(isConflicted(v)).toBe(true);
          const c = v as Conflicted;
          expect(c.siblings).toStrictEqual(expected);
          c.siblings.forEach((s, j) => expect(isDeleted(s)).toBe(deletes[j]));
          expect(c.mine).toStrictEqual(expected[0]);
          expect(c.theirs).toStrictEqual(expected[1]);
          expect(isDeleted(c.mine)).toBe(deletes[0]);
          expect(isDeleted(c.theirs)).toBe(deletes[1]);
          const hasAncestor = !deletes[1] && runnerUpPrev === 'kept';
          expect('ancestor' in c).toBe(hasAncestor);
          if (hasAncestor) expect(c.ancestor).toBe('base1');
          expect(c.siblings).not.toContain(undefined);
          expect(Object.values(c)).not.toContain(undefined);
          expectFreshMarkers(c);
          expectJsonSafe(c);
        });
      }
    }
  }

  it('two replicas folding the same siblings in every arrival order produce deep-equal conflicts', () => {
    for (const n of [2, 3, 4]) {
      for (let mask = 0; mask < 1 << n; mask++) {
        const { envs, expected } = planOf(n, mask, 'kept');
        const reference = foldOf(envs).v;
        expect((reference as Conflicted).siblings).toStrictEqual(expected);
        for (const order of permutations(envs)) {
          const { v } = foldOf(order);
          expect(v).toStrictEqual(reference);
          expect(roundTripJson(v)).toStrictEqual(roundTripJson(reference));
        }
      }
    }
  });

  it('a normal write citing every sibling collapses the conflict', () => {
    for (const n of [2, 3, 4]) {
      for (let mask = 0; mask < 1 << n; mask++) {
        const { envs } = planOf(n, mask, 'kept');
        const { conv, v } = foldOf(envs);
        expect(isConflicted(v)).toBe(true);
        const cites = envs.map((e) => ({ origin: e.origin, hlc: e.hlc }));
        conv.ingest(
          env('r', n + 1, [setOp(['v'], 'resolved', { value: v }, cites)]),
        );
        const after = (conv.materialize() as { v: unknown }).v;
        expect(after).toBe('resolved');
        expect(isConflicted(after)).toBe(false);
      }
    }
  });

  it('a conflict nested inside a larger value round-trips with it', () => {
    const conv = createConvergingApply({
      policies: [{ path: ['doc', 'items', '*', 'title'], merge: preserve }],
    });
    const base = {
      doc: { items: { a: { title: 't', tags: ['x'] }, b: { title: 'u' } } },
      n: 1,
    };
    conv.ingest(env('seed', 1, [setOp([], base)]));
    conv.ingest(
      env('a', 2, [setOp(['doc', 'items', 'a', 'title'], 'A', { value: 't' })]),
    );
    conv.ingest(env('b', 3, [delOp(['doc', 'items', 'a', 'title'], 't')]));
    const root = conv.materialize() as {
      doc: { items: Record<string, { title: unknown }> };
    };
    const c = root.doc.items['a'].title;
    expect(isConflicted(c)).toBe(true);
    expect((c as Conflicted).siblings).toStrictEqual([MARKER, 'A']);
    expect((c as Conflicted).ancestor).toBe('t');
    for (const copy of [roundTripJson(root), structuredClone(root)]) {
      expect(copy).toStrictEqual(root);
      const t = copy.doc.items['a'].title;
      expect(isConflicted(t)).toBe(true);
      expect(isDeleted((t as Conflicted).mine)).toBe(true);
    }
  });
});
