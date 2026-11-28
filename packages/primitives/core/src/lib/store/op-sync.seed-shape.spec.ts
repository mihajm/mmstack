import { describe, expect, it } from 'vitest';
import {
  OP_PROTO_VERSION,
  validateEnvelope,
  type OpEnvelope,
  type SyncOp,
} from './op-sync';

// The seed mark in the client's validator: present, it must be `true` on exactly one root `set`
// that cites nothing at epoch 0, or the envelope is rejected 'seed-shape'; a general fault is
// reported first. The relay's twin is held to the same rows in its own spec.

const op = (over: Record<string, unknown> = {}): SyncOp =>
  ({
    kind: 'set',
    path: ['a'],
    next: 1,
    cites: [],
    epoch: 0,
    ...over,
  }) as SyncOp;
const root = (over: Record<string, unknown> = {}) =>
  op({ path: [], next: { k: 1 }, ...over });
const base = (over: Record<string, unknown> = {}): OpEnvelope =>
  ({
    proto: OP_PROTO_VERSION,
    instance: 'g1',
    origin: 'o1',
    writer: 'w1',
    version: 1,
    hlc: { p: 5, l: 0 },
    policyVersion: 0,
    ops: [op()],
    ...over,
  }) as OpEnvelope;
const seed = (over: Record<string, unknown> = {}): OpEnvelope =>
  base({ seed: true, ops: [root()], ...over });
const validate = (env: unknown) => validateEnvelope(env as OpEnvelope);

describe('validateEnvelope: the seed mark', () => {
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
