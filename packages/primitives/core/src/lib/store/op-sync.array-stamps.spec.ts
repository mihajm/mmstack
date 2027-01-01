import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { ArrayStamps } from './array-stamps';
import {
  createConvergingApply,
  OP_PROTO_VERSION,
  opSync,
  validateEnvelope,
  type OpEnvelope,
  type SyncOp,
  type SyncSibling,
} from './op-sync';

// Nothing reads the stamps of an array on their way, so a road that loses them loses them silently.
// Each spec sends them down one road and compares what comes out.

const ROWS = [
  { id: 1, title: 'milk', done: true },
  { id: 2, title: 'eggs', done: false },
];
const STAMPS: ArrayStamps = {
  base: '12sdyoh.17k2cya',
  origins: ['a', 'z'],
  dots: [[1, 1, 3]],
  places: [[[0, 'done'], [1]], [[0, 'title']]],
  seen: [[0, 1, 0, 2]],
};
const MET: ArrayStamps = { origins: ['z'], seen: [[0, 1, 3]] };

const env = (
  version: number,
  ops: readonly object[],
  over: Partial<OpEnvelope> = {},
): OpEnvelope => ({
  proto: OP_PROTO_VERSION,
  instance: '',
  origin: 'b',
  writer: 'w',
  version,
  hlc: { p: 4 + version, l: 0 },
  policyVersion: 0,
  ops: ops.map((op) => ({ cites: [], epoch: 0, ...op }) as unknown as SyncOp),
  ...over,
});
const bare = { kind: 'set', path: ['todos'], next: ROWS };
const list = { ...bare, st: STAMPS };
const gone = { kind: 'delete', path: ['todos'], prev: ROWS, st: MET };
const clear = { kind: 'clear', path: ['todos'], st: MET };
const KINDS = [
  ['set', list, STAMPS],
  ['delete', gone, MET],
  ['clear', clear, MET],
] as const;

type Doc = { todos?: unknown; v?: number };
const replica = (onReject?: (env: OpEnvelope, reason: string) => void) =>
  TestBed.runInInjectionContext(() => {
    const doc = signal<Doc>({ todos: [] });
    return { doc, sync: opSync(doc, { writer: 'me', onReject }) };
  });
const stampsAt = (r: ReturnType<typeof replica>) =>
  r.sync.liveAt(['todos']).map((s) => s.st);
const wired = <T>(v: T): T => JSON.parse(JSON.stringify(v));

describe('validateEnvelope: the stamps of an array', () => {
  it.each(KINDS)('accepts them beside a %s', (_kind, op) => {
    expect(validateEnvelope(env(1, [op]))).toBeNull();
  });

  it.each([
    ['stamps', null],
    ['stamps-shape', { ...STAMPS, base: undefined }],
    ['stamps-origins', { ...STAMPS, origins: ['a', 'a'] }],
    ['stamps-dot', { ...STAMPS, dots: [[2, 1, 3]] }],
    ['stamps-epoch', { ...STAMPS, dots: [[1, 1, 3, 1]] }],
    ['stamps-ahead', { ...STAMPS, dots: [[1, 5, 0]] }],
    ['stamps-seen', { ...STAMPS, seen: [[0, 5, 0]] }],
    ['stamps-seen', { ...STAMPS, seen: [[0, 1, 0, -1]] }],
    ['stamps-place', { ...STAMPS, places: [[[2]], []] }],
  ])('refuses the envelope: %s', (reason, st) => {
    expect(validateEnvelope(env(1, [{ ...list, st }]))).toBe(reason);
  });

  it('reads them after the epoch and the cites of their op, and before its path is looked for twice', () => {
    const bad = { ...list, st: null };
    expect(validateEnvelope(env(1, [{ ...bad, epoch: -1 }]))).toBe('epoch');
    expect(validateEnvelope(env(1, [{ ...bad, cites: [{}] }]))).toBe('cites');
    expect(validateEnvelope(env(1, [bare, bad]))).toBe('stamps');
    expect(
      validateEnvelope(env(1, [bad], { seed: 1 as unknown as true })),
    ).toBe('stamps');
  });
});

describe('the register: a sibling keeps the stamps of its write', () => {
  const siblingOf = (s: ReturnType<typeof createConvergingApply>) =>
    s.checkpoint().flatMap((r) => r.siblings)[0];

  it.each(KINDS)('a %s, also over a checkpoint', (_kind, op, stamps) => {
    const s = createConvergingApply();
    s.ingest(env(1, [op]));
    expect(siblingOf(s).st).toEqual(stamps);
    const t = createConvergingApply();
    t.load(wired(s.checkpoint()));
    expect(JSON.stringify(t.checkpoint())).toBe(JSON.stringify(s.checkpoint()));
  });

  it('a delete of an old checkpoint loses the value it deleted and keeps its stamps', () => {
    const old = {
      kind: 'delete',
      writer: 'b',
      origin: 'b',
      hlc: { p: 5, l: 0 },
      epoch: 0,
      prev: ROWS,
      st: MET,
    } as SyncSibling;
    const s = createConvergingApply();
    s.load([{ path: ['todos'], siblings: [old], water: {} }]);
    expect(siblingOf(s)).not.toHaveProperty('prev');
    expect(siblingOf(s).st).toEqual(MET);
  });

  it('a later write of the origin without stamps leaves none behind', () => {
    const s = createConvergingApply();
    s.ingest(env(1, [list]));
    s.ingest(env(2, [bare]));
    expect(siblingOf(s)).not.toHaveProperty('st');
  });

  it('without stamps the text of a checkpoint is what it was', () => {
    const s = createConvergingApply();
    s.ingest(env(1, [{ ...bare, prev: [], st: undefined }]));
    expect(siblingOf(s)).not.toHaveProperty('st');
    expect(JSON.stringify(siblingOf(s))).toBe(
      `{"kind":"set","writer":"w","origin":"b","hlc":{"p":5,"l":0},"epoch":0,"value":${JSON.stringify(ROWS)},"prev":[]}`,
    );
  });
});

describe('opSync: stamps on every road into and out of a replica', () => {
  it('receive, a snapshot, and the peer that loads it', () => {
    const a = replica();
    a.sync.receive(wired(env(1, [list])));
    expect(stampsAt(a)).toEqual([STAMPS]);
    const b = replica();
    b.sync.hydrate(wired(a.sync.snapshot()));
    expect(stampsAt(b)).toEqual([STAMPS]);
    expect(b.sync.snapshot().registers).toEqual(a.sync.snapshot().registers);
  });

  it('an own write of an earlier session: a restored tail, and one applied over a checkpoint', () => {
    const a = replica();
    a.sync.restore([wired(env(1, [list]))]);
    expect(stampsAt(a)).toEqual([STAMPS]);
    const b = replica();
    b.sync.hydrate({ root: { todos: [] }, registers: [], wm: {} }, [
      wired(env(1, [list])),
    ]);
    expect(stampsAt(b)).toEqual([STAMPS]);
  });

  it('refuses malformed stamps whole and tells onReject', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const reasons: string[] = [];
    const a = replica((_env, reason) => void reasons.push(reason));
    a.sync.receive(
      env(1, [
        { kind: 'set', path: ['v'], next: 1 },
        { ...list, st: {} },
      ]),
    );
    expect(reasons).toEqual(['stamps-shape']);
    expect(a.doc()).toEqual({ todos: [] });
    warn.mockRestore();
  });

  it('loads a checkpoint of protocol 7, which has none', () => {
    const a = replica();
    a.sync.receive(env(1, [bare]));
    const b = replica();
    b.sync.hydrate({ ...wired(a.sync.snapshot()), proto: 7 });
    expect(b.doc().todos).toEqual(ROWS);
    expect(b.sync.liveAt(['todos'])[0]).not.toHaveProperty('st');
  });
});
