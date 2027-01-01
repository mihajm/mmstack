import { signal, type WritableSignal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';
import { createHlcClock } from './hlc';
import {
  defaultFold,
  OP_PROTO_VERSION,
  opSync,
  type FoldPolicyEntry,
  type OpEnvelope,
  type OpSyncCheckpoint,
  type SyncOp,
} from './op-sync';

// The properties of `atomic-receive.model.spec.ts`, pointed at the real `opSync`: a raise at each
// place where `receive` and `hydrate` call code the replica does not own.
//
//   A1  the state after is the state had the envelope (or checkpoint) never come, or the state of
//       a clean take; which of the two is fixed per place
//   A2  the origin's number says the envelope is held exactly when the registers hold it
//   A4  once nothing raises any more, delivering it again ends where a replica that met the raise
//       in its own pending write alone ends
//   A5  the replica sends nothing its user did not write
//
// Nobody is told inside a receive or a hydrate: subscribers are told of an own write after the
// envelope's step, and after a checkpoint is loaded. So one that raises there leaves the envelope
// taken or the checkpoint loaded ("a subscriber raises when it is told of the pending own write",
// for a receive and for a hydrate).
//
// A scenario listed in `RED` is one the code does not meet yet: it runs under `it.fails`, so the
// file is green while the defect stands and turns red when the defect is fixed. Fixing one means
// removing its name from `RED`.
//
// NON-COVERAGE: everything the model lists, and here also: more than one raise in a call, a
// pending own write at the path the envelope writes, arrays, deletes, nested paths, merge
// policies, `restore`, `seed`, `emitOps` and scopes, the relay and every transport.

type Doc = { n: number; k: number; m: number };
type Raise =
  | 'gap'
  | 'floor'
  | 'own-fold'
  | 'send'
  | 'observe'
  | 'fold'
  | 'equal'
  | 'after-set';
type Mode = 'driver' | 'effect';
const OWN_PHASE: ReadonlySet<Raise> = new Set<Raise>([
  'floor',
  'own-fold',
  'send',
]);

const RED: ReadonlySet<string> = new Set<string>([]);

const sorted = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(sorted)
    : v && typeof v === 'object'
      ? Object.fromEntries(
          Object.keys(v as object)
            .sort()
            .map((key) => [key, sorted((v as Record<string, unknown>)[key])]),
        )
      : v;
const show = (v: unknown): string => JSON.stringify(sorted(v));

type Write = {
  readonly key: keyof Doc;
  readonly next: number;
  readonly cites?: SyncOp['cites'];
};

const envelope = (
  origin: string,
  version: number,
  p: number,
  writes: readonly Write[],
): OpEnvelope => ({
  proto: OP_PROTO_VERSION,
  instance: 'g',
  origin,
  writer: `${origin}-writer`,
  version,
  hlc: { p, l: 0 },
  policyVersion: 0,
  ops: writes.map((w) => ({
    kind: 'set',
    path: [w.key],
    next: w.next,
    cites: w.cites ?? [],
    epoch: 0,
  })),
});

function replica(mode: Mode) {
  const armed: { kind: Raise | null; skip: number } = { kind: null, skip: 0 };
  const hit = (kind: Raise): void => {
    if (armed.kind !== kind) return;
    if (armed.skip-- > 0) return;
    armed.kind = null;
    throw new Error(`${kind} raised`);
  };
  const source = signal<Doc>(
    { n: 0, k: 0, m: 0 },
    {
      equal: (a, b) => {
        hit('equal');
        return Object.is(a, b);
      },
    },
  );
  const plainSet = source.set.bind(source);
  (source as { set: WritableSignal<Doc>['set'] }).set = (v) => {
    plainSet(v);
    hit('after-set');
  };
  const foldAs =
    (kind: Raise): FoldPolicyEntry['fold'] =>
    (sibs, ctx) => {
      hit(kind);
      return defaultFold(sibs, ctx);
    };
  const folds: FoldPolicyEntry[] = [
    { path: 'n', fold: foldAs('fold') },
    { path: 'k', fold: foldAs('fold') },
    { path: 'm', fold: foldAs('own-fold') },
  ];
  const sent: OpEnvelope[] = [];
  const clock = createHlcClock(() => 100);
  const make = () =>
    opSync(source, {
      writer: 'me',
      origin: 'me',
      clock: {
        next: () => clock.next(),
        observe: (remote) => {
          hit('observe');
          clock.observe(remote);
        },
      },
      ...(mode === 'driver'
        ? { driver: () => ({ destroy: () => undefined }) }
        : {}),
      folds,
      emissionFloor: () => {
        hit('floor');
        return 0;
      },
      onGap: () => hit('gap'),
    });
  const sync = mode === 'driver' ? make() : TestBed.runInInjectionContext(make);
  sync.subscribe((env) => {
    hit('send');
    sent.push(env);
  });
  const sentOf = (): string =>
    show(
      sent.map((e) => [
        e.version,
        e.ops.map((o) => [o.kind, o.path, (o as { next?: unknown }).next]),
      ]),
    );
  /** What can be read without flushing: the document, the numbers, the applied stamps, the live writes. */
  const held = (): string =>
    show({
      root: source(),
      numbers: sync.watermark(),
      applied: sync.appliedFrontier(),
      live: sync.liveUnder([]).map((r) => ({
        path: r.path,
        siblings: r.siblings.map((s) => [s.origin, s.hlc, s.kind, s.value]),
      })),
    });
  /** Everything, once settled: flushes first. */
  const all = (): string => {
    sync.flush();
    const snap = sync.snapshot();
    return show({
      root: snap.root,
      numbers: snap.wm,
      registers: [...snap.registers]
        .map((r) => ({
          path: r.path.join('.'),
          siblings: [...r.siblings].sort((a, b) =>
            a.origin < b.origin ? -1 : 1,
          ),
          water: r.water,
        }))
        .sort((a, b) => (a.path < b.path ? -1 : 1)),
      applied: sync.appliedFrontier(),
      behind: sync.behind(),
      sent: sentOf(),
    });
  };
  return {
    source,
    sync,
    sentOf,
    held,
    all,
    arm: (kind: Raise, skip = 0): void => {
      armed.kind = kind;
      armed.skip = skip;
    },
    disarm: (): void => {
      armed.kind = null;
    },
    armedStill: (): boolean => armed.kind !== null,
  };
}

type Replica = ReturnType<typeof replica>;

type Scenario = {
  readonly name: string;
  readonly raise: Raise;
  readonly skip?: number;
  readonly modes: readonly Mode[];
  readonly prior?: (r: Replica) => void;
  readonly pending?: boolean;
  readonly leaves: 'nothing' | 'whole';
};

const R1 = envelope('r', 1, 10, [{ key: 'n', next: 5 }]);
const R2 = envelope('r', 2, 20, [
  { key: 'n', next: 7, cites: [{ origin: 'r', hlc: { p: 10, l: 0 } }] },
]);
const R3 = envelope('r', 3, 30, [{ key: 'n', next: 9 }]);
const Q1 = envelope('q', 1, 15, [{ key: 'n', next: 6 }]);
const TWO = envelope('r', 1, 10, [
  { key: 'k', next: 3 },
  { key: 'n', next: 7 },
]);

const BOTH: readonly Mode[] = ['driver', 'effect'];

type ReceiveScenario = Scenario & { readonly env: OpEnvelope };

const RECEIVE: readonly ReceiveScenario[] = [
  {
    name: 'the gap callback raises',
    raise: 'gap',
    modes: BOTH,
    prior: (r) => r.sync.receive(R1),
    env: R3,
    leaves: 'nothing',
  },
  {
    // subscribers are told after the envelope's step, so one that raises cannot keep it out
    name: 'a subscriber raises when it is told of the pending own write',
    raise: 'send',
    modes: ['driver'],
    pending: true,
    env: R1,
    leaves: 'whole',
  },
  {
    name: 'a pending own write cannot be stamped',
    raise: 'floor',
    modes: BOTH,
    pending: true,
    env: R1,
    leaves: 'nothing',
  },
  {
    name: 'a pending own write cannot be folded',
    raise: 'own-fold',
    modes: BOTH,
    pending: true,
    env: R1,
    leaves: 'nothing',
  },
  {
    name: 'the clock raises when it observes the stamp',
    raise: 'observe',
    modes: ['driver'],
    pending: true,
    env: R1,
    leaves: 'nothing',
  },
  {
    name: 'the fold of the arriving write raises',
    raise: 'fold',
    modes: BOTH,
    env: R1,
    leaves: 'nothing',
  },
  {
    name: 'the fold of the second of two registers raises',
    raise: 'fold',
    skip: 1,
    modes: ['driver'],
    env: TWO,
    leaves: 'nothing',
  },
  {
    name: 'the fold raises over a register that already shows a value',
    raise: 'fold',
    modes: ['driver'],
    prior: (r) => {
      r.sync.receive(Q1);
      r.sync.receive(R1);
    },
    env: R2,
    leaves: 'nothing',
  },
  {
    name: 'the document refuses the set',
    raise: 'equal',
    modes: BOTH,
    pending: true,
    env: R1,
    leaves: 'nothing',
  },
  {
    name: 'the document raises after it took the set',
    raise: 'after-set',
    modes: BOTH,
    pending: true,
    env: R1,
    leaves: 'whole',
  },
];

const attempt = (f: () => void): string | null => {
  try {
    f();
    return null;
  } catch (e) {
    return (e as Error).message;
  }
};

function prepare(s: Scenario, mode: Mode): Replica {
  const r = replica(mode);
  s.prior?.(r);
  r.sync.flush();
  if (s.pending) r.source.update((d) => ({ ...d, m: 1 }));
  return r;
}

/** The three twins of one scenario, each after its own step: the raise, no arrival, a clean take. */
function twins(s: Scenario, mode: Mode, take: (r: Replica) => void) {
  const run = prepare(s, mode);
  const none = prepare(s, mode);
  const whole = prepare(s, mode);
  take(whole);
  run.arm(s.raise, s.skip);
  const raised = attempt(() => take(run));
  expect(raised).toBe(`${s.raise} raised`);
  expect(run.armedStill()).toBe(false);
  if (OWN_PHASE.has(s.raise)) {
    none.arm(s.raise, s.skip);
    expect(attempt(() => none.sync.flush())).toBe(`${s.raise} raised`);
  }
  return { run, none, whole };
}

describe('receive when something raises: the real opSync', () => {
  for (const s of RECEIVE) {
    for (const mode of s.modes) {
      const name = `receive · ${mode} · ${s.name}`;
      (RED.has(name) ? it.fails : it)(name, () => {
        const { run, none, whole } = twins(s, mode, (r) =>
          r.sync.receive(s.env),
        );
        // the envelope taken and the own send lost: the twin whose own send raised the same way,
        // and which then took the envelope
        const lostSend = s.leaves === 'whole' && OWN_PHASE.has(s.raise);
        if (lostSend) none.sync.receive(s.env);
        const target = lostSend || s.leaves !== 'whole' ? none : whole;
        // A2
        const number =
          (run.sync.watermark()[s.env.origin] ?? 0) >= s.env.version;
        const stamp =
          (run.sync.appliedFrontier()[s.env.origin]?.p ?? -1) >= s.env.hlc.p;
        const registers = s.env.ops.every((op) =>
          run.sync
            .liveAt(op.path)
            .some(
              (sib) => sib.origin === s.env.origin && sib.hlc.p === s.env.hlc.p,
            ),
        );
        expect({ number, stamp }).toEqual({
          number: registers,
          stamp: registers,
        });
        expect(registers).toBe(s.leaves === 'whole');
        // A1, on what can be read without flushing
        if (
          !OWN_PHASE.has(s.raise) &&
          s.raise !== 'gap' &&
          s.leaves === 'nothing'
        )
          none.sync.flush();
        if (mode === 'effect') {
          run.sync.flush();
          target.sync.flush();
        }
        expect(run.held()).toBe(target.held());
        // A5
        run.sync.flush();
        none.sync.flush();
        whole.sync.flush();
        expect(run.sentOf()).toBe(target.sentOf());
        // A4
        run.sync.receive(s.env);
        none.sync.receive(s.env);
        expect(run.all()).toBe(none.all());
        if (!OWN_PHASE.has(s.raise)) expect(run.all()).toBe(whole.all());
      });
    }
  }
});

// A peer's checkpoint: it holds both of r's writes and q's, and nothing of this replica. It covers
// every remote write the replica holds; a checkpoint that does not is another defect (its numbers
// are joined while its registers are replaced) and is kept out of these scenarios.
function checkpoint(): OpSyncCheckpoint<Doc> {
  const peer = replica('driver');
  peer.sync.receive(R1);
  peer.sync.receive(R2);
  peer.sync.receive(envelope('q', 1, 25, [{ key: 'k', next: 8 }]));
  return peer.sync.snapshot() as OpSyncCheckpoint<Doc>;
}

/** Before a hydrate: an own write already sent (it will be replayed) and one remote write held. */
const settled = (r: Replica): void => {
  r.source.update((d) => ({ ...d, m: 4 }));
  r.sync.flush();
  r.sync.receive(R1);
};

const HYDRATE: readonly Scenario[] = [
  {
    // subscribers are told after the checkpoint is loaded, so one that raises cannot keep it out
    name: 'a subscriber raises when it is told of the pending own write',
    raise: 'send',
    modes: ['driver'],
    prior: settled,
    pending: true,
    leaves: 'whole',
  },
  {
    name: 'the clock raises when it observes a loaded stamp',
    raise: 'observe',
    modes: ['driver'],
    prior: settled,
    leaves: 'nothing',
  },
  {
    name: 'the fold of a loaded register raises',
    raise: 'fold',
    skip: 1,
    modes: BOTH,
    prior: settled,
    leaves: 'nothing',
  },
  {
    name: 'the fold of the replayed own write raises',
    raise: 'own-fold',
    modes: ['driver'],
    prior: settled,
    leaves: 'nothing',
  },
  {
    name: 'the document refuses the set',
    raise: 'equal',
    modes: BOTH,
    prior: settled,
    leaves: 'nothing',
  },
  {
    name: 'the document raises after it took the set',
    raise: 'after-set',
    modes: ['driver'],
    prior: settled,
    leaves: 'whole',
  },
];

describe('hydrate when something raises: the real opSync', () => {
  for (const s of HYDRATE) {
    for (const mode of s.modes) {
      const name = `hydrate · ${mode} · ${s.name}`;
      (RED.has(name) ? it.fails : it)(name, () => {
        const state = checkpoint();
        const own = s.pending === true;
        const run = prepare(s, mode);
        const none = prepare(s, mode);
        const whole = prepare(s, mode);
        whole.sync.hydrate(state);
        run.arm(s.raise, s.skip);
        expect(attempt(() => run.sync.hydrate(state))).toBe(
          `${s.raise} raised`,
        );
        expect(run.armedStill()).toBe(false);
        if (own) {
          none.arm(s.raise, s.skip);
          expect(attempt(() => none.sync.flush())).toBe(`${s.raise} raised`);
        }
        // the checkpoint loaded and the own send lost: the twin whose own send raised the same
        // way, and which then loaded the checkpoint
        const lostSend = own && s.leaves === 'whole';
        if (lostSend) none.sync.hydrate(state);
        const target = lostSend || s.leaves !== 'whole' ? none : whole;
        // A1
        expect(run.held()).toBe(target.held());
        // A5
        run.sync.flush();
        none.sync.flush();
        whole.sync.flush();
        expect(run.sentOf()).toBe(target.sentOf());
        // A4
        run.sync.hydrate(state);
        none.sync.hydrate(state);
        expect(run.all()).toBe(none.all());
        if (!own) expect(run.all()).toBe(whole.all());
      });
    }
  }
});
