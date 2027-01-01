import { describe, expect, it } from 'vitest';
import { validateEnvelope } from './validate';
import { MESH_PROTO_VERSION, type OpEnvelope, type SyncOp } from './wire';

const op = (over: Record<string, unknown> = {}): SyncOp =>
  ({
    kind: 'set',
    path: ['a'],
    next: 1,
    cites: [],
    epoch: 0,
    ...over,
  }) as SyncOp;

const base = (over: Record<string, unknown> = {}): OpEnvelope =>
  ({
    proto: MESH_PROTO_VERSION,
    instance: 'g1',
    origin: 'o1',
    writer: 'w1',
    version: 1,
    hlc: { p: 5, l: 0 },
    policyVersion: 0,
    ops: [op()],
    ...over,
  }) as OpEnvelope;

const withOp = (over: Record<string, unknown>): OpEnvelope =>
  base({ ops: [op(over)] });

const validate = (env: unknown) => validateEnvelope(env as OpEnvelope);

// The reason codes are a stable public surface: an adapter reads them from
// `PolicyViolation.detail`, and the client twin in primitives returns the same code.
describe('validateEnvelope: the reason for each malformed shape', () => {
  const rows: [string, unknown, string][] = [
    ['null envelope', null, 'envelope'],
    ['a number for an envelope', 5, 'envelope'],
    ['missing instance', base({ instance: undefined }), 'instance'],
    [
      'a control character in the instance',
      base({ instance: 'g\u0001' }),
      'instance',
    ],
    ['empty origin', base({ origin: '' }), 'origin'],
    [
      'a control character in the origin',
      base({ origin: 'o\u0000' }),
      'origin',
    ],
    [
      'a control character in the writer',
      base({ writer: 'w\u001f' }),
      'writer',
    ],
    ['empty writer', base({ writer: '' }), 'writer'],
    ['NaN physical time', base({ hlc: { p: NaN, l: 0 } }), 'hlc'],
    ['infinite logical counter', base({ hlc: { p: 1, l: Infinity } }), 'hlc'],
    ['null hlc', base({ hlc: null }), 'hlc'],
    ['missing hlc', base({ hlc: undefined }), 'hlc'],
    ['version 0', base({ version: 0 }), 'version'],
    ['version -1', base({ version: -1 }), 'version'],
    ['version 2.5', base({ version: 2.5 }), 'version'],
    ['version 2 ** 53', base({ version: 2 ** 53 }), 'version'],
    ['missing ops', base({ ops: undefined }), 'ops'],
    ['an object for ops', base({ ops: { 0: op() } }), 'ops'],
    ['a null op', base({ ops: [null] }), 'op'],
    ['an unknown op kind', withOp({ kind: 'weird' }), 'kind'],
    ['a string for a path', withOp({ path: 'nope' }), 'path'],
    ['missing path', withOp({ path: undefined }), 'path'],
    ['an empty segment', withOp({ path: ['x', ''] }), 'path-empty'],
    [
      'a control character in a segment',
      withOp({ path: ['x\u001fy'] }),
      'path-control',
    ],
    [
      'a __proto__ segment',
      withOp({ path: ['cfg', '__proto__'] }),
      'path-proto',
    ],
    ['a root delete', withOp({ kind: 'delete', path: [] }), 'root-op'],
    ['a root clear', withOp({ kind: 'clear', path: [] }), 'root-op'],
    ['epoch -1', withOp({ epoch: -1 }), 'epoch'],
    ['epoch NaN', withOp({ epoch: NaN }), 'epoch'],
    ['epoch 0.5', withOp({ epoch: 0.5 }), 'epoch'],
    ['epoch 2 ** 53', withOp({ epoch: 2 ** 53 }), 'epoch'],
    ['missing epoch', withOp({ epoch: undefined }), 'epoch'],
    ['missing cites', withOp({ cites: undefined }), 'cites'],
    ['an object for cites', withOp({ cites: {} }), 'cites'],
    ['a null cite', withOp({ cites: [null] }), 'cites'],
    [
      'a cite with an empty origin',
      withOp({ cites: [{ origin: '', hlc: { p: 1, l: 0 } }] }),
      'cites',
    ],
    [
      'a cite with a NaN stamp',
      withOp({ cites: [{ origin: 'o2', hlc: { p: NaN, l: 0 } }] }),
      'cites',
    ],
    [
      'a cite with a null stamp',
      withOp({ cites: [{ origin: 'o2', hlc: null }] }),
      'cites',
    ],
    ['two ops on one path', base({ ops: [op(), op({ next: 2 })] }), 'dup-path'],
    [
      'two ops on one numeric path',
      base({ ops: [op({ path: ['a', 0] }), op({ path: ['a', '0'] })] }),
      'dup-path',
    ],
  ];

  it.each(rows)('%s', (_, env, reason) => {
    expect(validate(env)).toBe(reason);
  });

  it('is total: no input throws', () => {
    for (const [, env] of rows) expect(() => validate(env)).not.toThrow();
  });
});

describe('validateEnvelope: path segments are property keys', () => {
  const bad: [string, unknown][] = [
    ['an array segment that joins to two segments', ['a\u001fb']],
    ['an array segment holding __proto__', ['__proto__']],
    ['null', null],
    ['undefined', undefined],
    ['a boolean', true],
    ['an object', { k: 1 }],
    ['a negative integer', -1],
    ['a fraction', 1.5],
    ['NaN', NaN],
    ['Infinity', Infinity],
  ];
  it.each(bad)('rejects %s with "path"', (_, seg) => {
    expect(validate(withOp({ path: [seg] }))).toBe('path');
    expect(validate(withOp({ path: ['ok', seg, 'x'] }))).toBe('path');
  });

  it('accepts strings and non-negative integers, spaces included', () => {
    expect(validate(withOp({ path: ['hello world', 0, 12, 'x'] }))).toBeNull();
    expect(
      validate(base({ origin: 'tab 1', writer: 'w 1', instance: 'g 1' })),
    ).toBeNull();
    expect(validate(base({ instance: '' }))).toBeNull();
  });
});

describe('validateEnvelope: well-formed envelopes', () => {
  it('accepts a base envelope, a root set, and clean cites', () => {
    expect(validate(base())).toBeNull();
    expect(validate(withOp({ path: [] }))).toBeNull();
    expect(
      validate(withOp({ cites: [{ origin: 'o2', hlc: { p: 1, l: 3 } }] })),
    ).toBeNull();
    expect(
      validate(base({ ops: [op({ path: [] }), op({ path: ['a', 0] })] })),
    ).toBeNull();
    expect(validate(withOp({ kind: 'delete', path: ['a'] }))).toBeNull();
    expect(validate(withOp({ kind: 'clear', path: ['a'] }))).toBeNull();
  });
});

describe('validateEnvelope: the seed mark', () => {
  const root = (over: Record<string, unknown> = {}) =>
    op({ path: [], next: { k: 1 }, ...over });
  const seed = (over: Record<string, unknown> = {}): OpEnvelope =>
    base({ seed: true, ops: [root()], ...over });

  it('accepts one root set that cites nothing at epoch 0, with or without a schema version', () => {
    expect(validate(seed())).toBeNull();
    expect(validate(seed({ schemaVersion: 3 }))).toBeNull();
    expect(validate(base({ ops: [root()] }))).toBeNull();
  });

  const misshapen: [string, unknown][] = [
    ['seed: false', seed({ seed: false })],
    ['a string mark', seed({ seed: 'true' })],
    ['a number mark', seed({ seed: 1 })],
    ['a null mark', seed({ seed: null })],
    ['an object mark', seed({ seed: {} })],
    ['no ops', seed({ ops: [] })],
    ['two ops', seed({ ops: [root(), op({ path: ['a'] })] })],
    ['a nested path', seed({ ops: [op({ path: ['a'] })] })],
    [
      'a cite',
      seed({ ops: [root({ cites: [{ origin: 'o2', hlc: { p: 1, l: 0 } }] })] }),
    ],
    ['a non-zero epoch', seed({ ops: [root({ epoch: 1 })] })],
    ['a delete', seed({ ops: [op({ kind: 'delete', path: ['a'] })] })],
    ['a clear', seed({ ops: [op({ kind: 'clear', path: ['a'] })] })],
  ];
  it.each(misshapen)('rejects %s with "seed-shape"', (_, env) => {
    expect(validate(env)).toBe('seed-shape');
  });

  const both: [string, unknown, string][] = [
    ['version 0 and seed: false', seed({ seed: false, version: 0 }), 'version'],
    [
      'a root delete and a string mark',
      seed({ seed: 'x', ops: [op({ kind: 'delete', path: [] })] }),
      'root-op',
    ],
    [
      'two ops on one path under a true mark',
      seed({ ops: [root(), root({ next: 2 })] }),
      'dup-path',
    ],
    [
      'a negative epoch on the root set',
      seed({ ops: [root({ epoch: -1 })] }),
      'epoch',
    ],
  ];
  it.each(both)('reports the general fault first: %s', (_, env, reason) => {
    expect(validate(env)).toBe(reason);
  });
});
