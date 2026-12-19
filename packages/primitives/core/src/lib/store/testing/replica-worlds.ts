import fc from 'fast-check';
import { merge3 } from '../fork-store';
import { diffOps, type StoreOp } from '../op-log';
import {
  createConvergingApply,
  OP_PROTO_VERSION,
  type ConvergingApply,
  type DotFrontier,
  type OpEnvelope,
} from '../op-sync';

// Worlds for the model specs that compare the states a replica can be in.
//
// A world is a short run of real writes and deliveries between a few replicas over one seeded document.
// Every write is diffed and stamped by the real store code against what its writer holds, so a world
// holds only envelopes a client can emit. The states compared are the causally closed subsets of the
// world's envelopes: each is a state some replica can be in. In a world with gaps a delivery hands over
// one envelope without its past, as the store allows, and every subset is a state.
//
// In a world with forks every replica also holds a fork of its document from the start. It stages
// edits on the fork and commits them later: the commit is stamped against what the replica had seen
// when it forked or last rebased, as a synced fork does.
//
// NON-COVERAGE (what these worlds do not reach):
// - several writes inside one commit scope, raw `emitOps` batches, seeds after the first
// - the fork is this file's own: it reconciles with `merge3` when it is staged on or committed, where
//   the real one reconciles whenever it is read
// - custom folds, merge policies, arrays, opaque values: only the default fold over scalars and records
// - two origins sharing a writer, two writers sharing an origin
// - the relay: admission, generations, cuts
// - worlds above 8 envelopes or 3 writers, and values outside a few small integers
// - the clock is this file's own: a write is stamped above everything its writer has applied, plus a
//   jump; `createHlcClock` is assumed to give the same guarantee and is not run here

export type Doc = Record<string, unknown>;
export type Edit = (doc: Doc, value: number) => Doc;

export type Step =
  | {
      readonly do: 'write';
      readonly origin: number;
      readonly edit: number;
      readonly value: number;
      readonly bump: boolean;
      readonly jump: number;
    }
  | { readonly do: 'deliver'; readonly to: number; readonly pick: number }
  | { readonly do: 'commit' | 'rebase'; readonly origin: number }
  | {
      readonly do: 'stage';
      readonly origin: number;
      readonly edit: number;
      readonly value: number;
    };

export type Rules = {
  readonly root: Doc;
  readonly edits: readonly Edit[];
  /** `false` models a wall clock: a writer's stamp ignores the stamps it has applied. */
  readonly observe?: boolean;
  /** A write holding an op at exactly this path is always written as an override. */
  readonly overrideAt?: readonly string[];
  /** A delivery hands over one envelope without the envelopes its writer held. */
  readonly gaps?: boolean;
  /** Each replica also holds a fork: it stages edits and commits them against what it saw at its last rebase. */
  readonly forks?: boolean;
};

export type World = {
  readonly seed: OpEnvelope;
  readonly envs: readonly OpEnvelope[];
  /** Per envelope, the envelopes its writer held when it wrote, as a bit mask. */
  readonly past: readonly number[];
  readonly gaps: boolean;
  /** Envelopes that left a live write at one of their paths uncited. */
  readonly stale: number;
};

export const ORIGINS = 3;
export const MAX_ENVS = 8;
export const SEED = 20261218;

export const isRec = (v: unknown): v is Doc =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export const without = (doc: Doc, key: string): Doc => {
  if (!Object.hasOwn(doc, key)) return doc;
  const { [key]: _gone, ...rest } = doc;
  return rest;
};

const samePath = (
  path: readonly (string | number)[],
  other: readonly string[] | undefined,
): boolean =>
  !!other &&
  path.length === other.length &&
  path.every((seg, i) => seg === other[i]);

export const seedOf = (root: Doc): OpEnvelope => ({
  proto: OP_PROTO_VERSION,
  instance: 'room',
  origin: 'seed',
  writer: 'seed',
  version: 1,
  hlc: { p: 0, l: 0 },
  policyVersion: 0,
  ops: [{ kind: 'set', path: [], next: root, cites: [], epoch: 0 }],
  seed: true,
});

type Fork = { frontier: DotFrontier; ancestor: Doc; staged: Doc };

export function run(steps: readonly Step[], rules: Rules): World {
  const seed = seedOf(rules.root);
  const envs: OpEnvelope[] = [];
  const past: number[] = [];
  let stale = 0;
  const replicas = Array.from({ length: ORIGINS }, (_, i) => {
    const conv = createConvergingApply({ origin: `o${i}` });
    conv.ingest(seed);
    const fork: Fork | undefined = rules.forks
      ? {
          frontier: conv.captureFrontier(),
          ancestor: rules.root,
          staged: rules.root,
        }
      : undefined;
    return { id: `o${i}`, conv, held: 0, clock: 0, version: 0, jump: 0, fork };
  });
  type Replica = (typeof replicas)[number];

  const mint = (
    r: Replica,
    ops: readonly StoreOp[],
    bump: boolean,
    frontier?: DotFrontier,
  ): void => {
    const stamped = r.conv.stamp(ops, {
      bump: bump || ops.some((op) => samePath(op.path, rules.overrideAt)),
      frontier,
      since: frontier && {
        origin: r.id,
        seq: r.conv.captureFrontier().seq,
      },
    });
    if (stamped.some((op) => r.conv.liveAt(op.path).length > op.cites.length))
      stale++;
    r.clock += 1 + r.jump;
    const env: OpEnvelope = {
      proto: OP_PROTO_VERSION,
      instance: 'room',
      origin: r.id,
      writer: r.id,
      version: ++r.version,
      hlc: { p: r.clock, l: 0 },
      policyVersion: 0,
      ops: stamped,
    };
    r.conv.ingest(env, { local: true, reconcile: !!frontier });
    past.push(r.held);
    r.held |= 1 << envs.length;
    envs.push(env);
  };

  // the fork takes in what the base has become, keeping its own edits
  const reconcile = (r: Replica, fork: Fork): void => {
    const base = r.conv.materialize() as Doc;
    fork.staged = merge3(fork.ancestor, fork.staged, base);
    fork.ancestor = base;
  };

  for (const step of steps) {
    if (step.do === 'deliver') {
      if (!envs.length) continue;
      const r = replicas[step.to];
      const i = step.pick % envs.length;
      const missing = ((rules.gaps ? 0 : past[i]) | (1 << i)) & ~r.held;
      for (let j = 0; j < envs.length; j++) {
        if (!(missing & (1 << j))) continue;
        r.conv.ingest(envs[j]);
        if (rules.observe !== false) r.clock = Math.max(r.clock, envs[j].hlc.p);
      }
      r.held |= missing;
      continue;
    }
    const r = replicas[step.origin];
    if (step.do === 'write') {
      if (envs.length === MAX_ENVS) continue;
      const before = r.conv.materialize() as Doc;
      const after = rules.edits[step.edit](before, step.value);
      const ops = diffOps(before, after, { arrays: 'unit' });
      if (!ops.length) continue;
      r.jump = step.jump;
      mint(r, ops, step.bump);
    } else if (step.do === 'stage') {
      if (!r.fork) continue;
      reconcile(r, r.fork);
      r.fork.staged = rules.edits[step.edit](r.fork.staged, step.value);
    } else if (step.do === 'rebase') {
      if (r.fork) r.fork.frontier = r.conv.captureFrontier();
    } else {
      if (!r.fork || envs.length === MAX_ENVS) continue;
      reconcile(r, r.fork);
      const before = r.conv.materialize() as Doc;
      const ops = diffOps(before, r.fork.staged, { arrays: 'unit' });
      if (!ops.length) continue;
      r.jump = 0;
      mint(r, ops, false, r.fork.frontier);
      reconcile(r, r.fork);
    }
  }
  return { seed, envs, past, gaps: !!rules.gaps, stale };
}

export function replay(world: World, mask: number): ConvergingApply {
  const conv = createConvergingApply();
  conv.ingest(world.seed);
  world.envs.forEach((env, i) => {
    if (mask & (1 << i)) conv.ingest(env);
  });
  return conv;
}

/**
 * The states a replica of this world can be in: every subset of its envelopes that holds the whole
 * past of each envelope in it, or every subset when deliveries can skip the past.
 */
export function closedSets(world: World): number[] {
  const out: number[] = [];
  for (let mask = 0; mask < 1 << world.envs.length; mask++) {
    let closed = true;
    if (world.gaps) {
      out.push(mask);
      continue;
    }
    for (let i = 0; closed && i < world.envs.length; i++) {
      if (mask & (1 << i) && (world.past[i] & mask) !== world.past[i])
        closed = false;
    }
    if (closed) out.push(mask);
  }
  return out;
}

export const bits = (mask: number): number => {
  let n = 0;
  for (let m = mask; m; m &= m - 1) n++;
  return n;
};

export const valueAt =
  (path: readonly string[]) =>
  (replica: ConvergingApply): unknown => {
    let cur: unknown = replica.materialize();
    for (const key of path) cur = isRec(cur) ? cur[key] : undefined;
    return cur;
  };

export const stepsFor = (rules: Rules): fc.Arbitrary<Step[]> =>
  fc.array(
    fc.oneof(
      {
        weight: 2,
        arbitrary: fc.record({
          do: fc.constant('write' as const),
          origin: fc.nat(ORIGINS - 1),
          edit: fc.nat(rules.edits.length - 1),
          value: fc.integer({ min: 1, max: 4 }),
          bump: fc.oneof(
            { weight: 9, arbitrary: fc.constant(false) },
            { weight: 1, arbitrary: fc.constant(true) },
          ),
          jump: fc.nat(2),
        }),
      },
      {
        weight: 1,
        arbitrary: fc.record({
          do: fc.constant('deliver' as const),
          to: fc.nat(ORIGINS - 1),
          pick: fc.nat(MAX_ENVS - 1),
        }),
      },
      {
        weight: rules.forks ? 2 : 0,
        arbitrary: fc.record({
          do: fc.constantFrom(
            'commit' as const,
            'commit' as const,
            'commit' as const,
            'rebase' as const,
          ),
          origin: fc.nat(ORIGINS - 1),
        }),
      },
      {
        weight: rules.forks ? 2 : 0,
        arbitrary: fc.record({
          do: fc.constant('stage' as const),
          origin: fc.nat(ORIGINS - 1),
          edit: fc.nat(rules.edits.length - 1),
          value: fc.integer({ min: 1, max: 4 }),
        }),
      },
    ),
    { maxLength: rules.forks ? 40 : 30, size: 'max' },
  );

export const show = (world: World, mask: number): string =>
  world.envs
    .filter((_, i) => mask & (1 << i))
    .map(
      (e) =>
        `${e.origin}@${e.hlc.p} ` +
        e.ops
          .map(
            (op) =>
              `${op.kind} ${op.path.join('.')}` +
              (op.kind === 'set' ? `=${JSON.stringify(op.next)}` : '') +
              ` epoch ${op.epoch} cites [${op.cites.map((c) => `${c.origin}@${c.hlc.p}`).join(', ')}]`,
          )
          .join(' + '),
    )
    .join(' | ') || '(the seed alone)';

export type Found<W> = { readonly world: World; readonly witness: W };

/** Searches generated worlds for one in which `find` returns a witness; returns the shrunk one, or `null`. */
export function searchWorlds<W>(
  rules: Rules,
  find: (world: World) => W | null,
  numRuns: number,
): Found<W> | null {
  const out = fc.check(
    fc.property(stepsFor(rules), (steps) => find(run(steps, rules)) === null),
    { numRuns, seed: SEED },
  );
  if (!out.failed) return null;
  const world = run((out.counterexample as [Step[]])[0], rules);
  const witness = find(world);
  // a run that failed without a witness that replays is a fault of this search, never a result
  if (!witness)
    throw new Error(
      `the search stopped on a world that holds no witness when replayed\n${String((out as { errorInstance?: unknown }).errorInstance ?? '')}`,
    );
  return { world, witness };
}

export type Read = (replica: ConvergingApply) => unknown;

export type Collision = {
  readonly a: number;
  readonly b: number;
  readonly key: string;
  readonly valueA: string;
  readonly valueB: string;
};

/** The smallest pair of states of this world that agree on `key` and differ on `value`, or `null`. */
export function findCollision(
  world: World,
  key: Read,
  value: Read,
): Collision | null {
  const first = new Map<string, { mask: number; value: string }[]>();
  let best: Collision | null = null;
  let bestSize = Infinity;
  for (const mask of closedSets(world)) {
    const replica = replay(world, mask);
    const k = JSON.stringify(key(replica) ?? null);
    const v = JSON.stringify(value(replica) ?? null);
    const seen = first.get(k);
    if (!seen) {
      first.set(k, [{ mask, value: v }]);
      continue;
    }
    for (const other of seen) {
      if (other.value === v) continue;
      const size = bits(mask) + bits(other.mask);
      if (size < bestSize) {
        bestSize = size;
        best = {
          a: other.mask,
          b: mask,
          key: k,
          valueA: other.value,
          valueB: v,
        };
      }
    }
    if (!seen.some((other) => other.value === v)) seen.push({ mask, value: v });
  }
  return best;
}

export const explainCollision = (world: World, c: Collision): string =>
  [
    `a:        ${show(world, c.a)}`,
    `b:        ${show(world, c.b)}`,
    `key(a) = key(b) = ${c.key}`,
    `value(a) = ${c.valueA}`,
    `value(b) = ${c.valueB}`,
  ].join('\n');

/** Over generated worlds: of the pairs of states with the same value, the share that also has the same key. */
export function sharedShare(
  rules: Rules,
  key: Read,
  value: Read,
  numRuns: number,
): number {
  let same = 0;
  let shared = 0;
  fc.assert(
    fc.property(stepsFor(rules), (steps) => {
      const world = run(steps, rules);
      const states = closedSets(world).map((mask) => {
        const replica = replay(world, mask);
        return {
          key: JSON.stringify(key(replica) ?? null),
          value: JSON.stringify(value(replica) ?? null),
        };
      });
      for (let i = 0; i < states.length; i++)
        for (let j = i + 1; j < states.length; j++) {
          if (states[i].value !== states[j].value) continue;
          same++;
          if (states[i].key === states[j].key) shared++;
        }
    }),
    { numRuns, seed: SEED },
  );
  return same ? shared / same : 0;
}

export const write = (
  origin: number,
  edit: number,
  value: number,
  jump = 0,
): Step => ({
  do: 'write',
  origin,
  edit,
  value,
  bump: false,
  jump,
});
export const deliver = (to: number, pick: number): Step => ({
  do: 'deliver',
  to,
  pick,
});
export const commit = (origin: number): Step => ({ do: 'commit', origin });
export const stage = (origin: number, edit: number, value: number): Step => ({
  do: 'stage',
  origin,
  edit,
  value,
});
