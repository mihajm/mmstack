import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OpPolicy, PolicyViolation } from './policy';
import { createRelay, type RelayOptions } from './relay';
import { MESH_PROTO_VERSION, type OpEnvelope, type ServerMsg } from './wire';

// A rule that throws refuses the write as one that answers no does, and the host hears of it.

const RULES = ['canWrite', 'validate', 'canBump', 'canMigrate'] as const;
type Rule = (typeof RULES)[number];

function room(rule: Rule, answer: () => boolean, over: RelayOptions = {}) {
  const errors: unknown[] = [];
  const violations: PolicyViolation[] = [];
  let armed = false;
  const relay = createRelay({
    policy: { [rule]: () => !armed || answer() } as OpPolicy,
    onViolation: (_room, v) => void violations.push(v),
    onPolicyError: (name, error, which) =>
      void errors.push([name, (error as Error).message, which]),
    ...over,
  });
  const join = (origin: string, writer = origin) => {
    const got: ServerMsg[] = [];
    const conn = relay.connect(
      { send: (m) => void got.push(m), close: () => undefined },
      { writer },
    );
    conn.receive({
      t: 'hello',
      room: 'r',
      origin,
      proto: MESH_PROTO_VERSION,
      policyVersion: 0,
      rid: 1,
      schemaVersion: 1,
    });
    let version = 0;
    const write = (more: Partial<OpEnvelope> = {}, epoch = 0): void =>
      conn.receive({
        t: 'env',
        room: 'r',
        env: {
          proto: 7,
          instance: relay.room('r')?.instance ?? '',
          origin,
          writer,
          version: ++version,
          hlc: { p: version, l: 0 },
          policyVersion: 0,
          ops: [
            { kind: 'set', path: [], next: { v: version }, cites: [], epoch },
          ],
          ...more,
        } as OpEnvelope,
      });
    return { got, write };
  };
  const a = join('a');
  const b = join('b');
  a.write({ seed: true, schemaVersion: 1 } as Partial<OpEnvelope>);
  armed = true;
  const offend = (): void =>
    rule === 'canMigrate'
      ? a.write({ schemaVersion: 2 } as Partial<OpEnvelope>)
      : a.write({}, rule === 'canBump' ? 1 : 0);
  /** What each member was told of the write. */
  const outcome = () => ({
    seq: relay.room('r')?.seq,
    a: a.got.slice(-1).map((m) => [m.t, (m as { reason?: string }).reason]),
    b: b.got.filter((m) => m.t === 'env').length,
  });
  return { join, offend, outcome, errors, violations };
}

const no = (): boolean => false;
const throws = (): boolean => {
  throw new Error('the rule threw');
};

describe('createRelay: a policy rule that throws', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(RULES)('%s: refused as if it had answered no', (rule) => {
    const refused = room(rule, no);
    refused.offend();
    const threw = room(rule, throws);
    expect(() => threw.offend()).not.toThrow();
    expect(threw.outcome()).toEqual(refused.outcome());
    expect(threw.outcome().b).toBe(1);
    expect(threw.errors).toEqual([['r', 'the rule threw', rule]]);
    expect(refused.errors).toEqual([]);
    expect(threw.violations.map((v) => v.reason)).toEqual(
      refused.violations.map((v) => v.reason),
    );
    expect(threw.violations.every((v) => v.detail === 'threw')).toBe(true);
  });

  it.each(['canWrite', 'validate', 'canMigrate'] as const)(
    '%s: only the connection of the write is ejected, the writer is not banned',
    (rule) => {
      for (const [answer, isBanned] of [
        [throws, false],
        [no, true],
      ] as const) {
        const r = room(rule, answer);
        const tab = r.join('a2', 'a');
        r.offend();
        expect(r.outcome().a[0][0]).toBe('eject');
        expect(tab.got.some((m) => m.t === 'eject')).toBe(isBanned);
        const again = r.join('a3', 'a');
        expect(again.got[0].t).toBe(isBanned ? 'reject' : 'welcome');
      }
    },
  );

  it('a host hook that throws changes nothing, and without one the console gets the error', () => {
    const r = room('canWrite', throws, { onPolicyError: throws });
    expect(() => r.offend()).not.toThrow();
    expect(r.outcome().b).toBe(1);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const quiet = room('canWrite', throws, { onPolicyError: undefined });
    quiet.offend();
    expect(log).toHaveBeenCalledTimes(1);
  });
});
