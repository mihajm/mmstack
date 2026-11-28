import { describe, expect, it } from 'vitest';
import { OP_PROTO_VERSION, validateEnvelope, type OpEnvelope } from './op-sync';

// The relay's twin is held to the same rows in its own spec.
const env = (schemaVersion: unknown): OpEnvelope =>
  ({
    proto: OP_PROTO_VERSION,
    instance: 'g',
    origin: 'o',
    writer: 'w',
    version: 1,
    hlc: { p: 1, l: 0 },
    policyVersion: 0,
    ops: [],
    schemaVersion,
  }) as unknown as OpEnvelope;

describe('validateEnvelope: a schema version is a safe integer', () => {
  it.each([
    ['a string', '9'],
    ['a fraction', 1.5],
    ['NaN', Number.NaN],
    ['null', null],
    ['2^53', 2 ** 53],
  ])("%s is malformed with the code 'schema-version'", (_label, value) => {
    expect(validateEnvelope(env(value))).toBe('schema-version');
  });

  it.each([
    ['absent', undefined],
    ['zero', 0],
    ['negative', -1],
    ['positive', 7],
  ])('%s is well formed', (_label, value) => {
    expect(validateEnvelope(env(value))).toBeNull();
  });
});
