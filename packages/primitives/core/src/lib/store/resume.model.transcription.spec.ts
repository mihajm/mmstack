import { signal } from '@angular/core';
import { describe, expect, it } from 'vitest';
import { compareHlc, createHlcClock, type Hlc } from './hlc';
import type { StoreOp } from './op-log';
import {
  OP_PROTO_VERSION,
  opSync,
  ownEpochs,
  validateEnvelope,
  type OpEnvelope,
  type OpSync,
  type OpSyncCheckpoint,
  type SyncSibling,
} from './op-sync';

/**
 * IMPL: the resume model's schedules and oracles, pointed at the real engine.
 *
 * The subject is `opSync` from `op-sync.ts`, never a copy of the model's engine. Every block under a
 * "model lines A-B" banner is re-declared from `resume.model.spec.ts` (it is not edited here) and
 * changed only at its seams. The model's mutants are not taken; the engine is broken by temporary
 * edits of `op-sync.ts` instead (table below).
 *
 * The world: the model's relay, peer, schedule steps, generators and oracles; the real engine as the
 * client's engine; the model's reducer `step` and its view as the journal's fold and as the engine's
 * holder (`emissionFloor` reads the fold of every record submitted in the boot, as in the model).
 *
 * SEAMS (each with what it loses):
 *  - paths: the model's '' is the real root `[]`, 'a' and 'b' are `['a']` and `['b']`. A root write by
 *    the client is a real root `set`, so the engine generates a real `clear` at 'a' and 'b' when it
 *    observes live siblings there; the fold, the relay and the oracles take a clear as one more own op
 *    at its path (the model has no clears outside its broken seed). The peer's writes are the model's:
 *    a peer root set generates no clears. A two-op write with the root puts the root op first (the
 *    real batch rule); otherwise the model's order. Loses: nothing the model asserts; adds clears.
 *  - values: a write's value is its content token (a root set holds `{ r: token }`, a peer root set
 *    `{ p: token }`); the model's content token is the real envelope as JSON, so a resend is equal and
 *    a remint is not. Loses: nothing.
 *  - stamps and dots: real hybrid clock stamps (`Hlc`), real dots (origin, stamp); the client's clock
 *    is `createHlcClock` over the world's wall (skew and crash moves as in the model), the peer's
 *    stamps are `{ p: peerClock, l: 0 }`. Every integer comparison of the model is `compareHlc`. A
 *    probe runs its clock at wall 0. Loses: the model's exact stamp numbers (pins assert ordering).
 *  - the engine: `opSync` over a plain signal store, origin 'c', with a no-op driver (no injector, no
 *    deferred outbox), `emissionFloor` given. A live write is `emitOps`, a fork commit and a held edit
 *    are `emitOps` inside `commitScope` with a frontier from `captureFrontier`; the boot frontier is
 *    captured before `restore`. A seed is `seed()`. Each call must hand exactly the envelopes it
 *    mints to the subscriber (one per write or seed, none for `restore` or `hydrate`), else 'H.emits'.
 *    A write in a fork cites, of what is live, exactly what was held as the fork opened, or what a
 *    later write of the same author held there had replaced, also where a checkpoint in between was
 *    without it, else 'H.fork': this suite's own check, for the arrival numbers a `hydrate` keeps.
 *    One that another write replaced since the fork opened arrives anew where a checkpoint has it.
 *  - a snapshot (welcome or requested) is a real checkpoint of the room's live siblings, water `{}`,
 *    wm `{}` (the high-water never travels through it), handed to `hydrate` with the fold's
 *    pending tail (`resume`) as `pending`. The own evidence of an install is `ownEpochs` of that
 *    checkpoint, read before the hydrate. Loses: water and settled garbage collection (`settle`).
 *  - `restore(resume, versionHigh, undefined, clockHigh)` on a fresh engine at every boot and probe;
 *    `adopt('g<gen>')` at every install; the boot's `instance` option is the restored generation.
 *  - a crash is a new engine built from the durable records only, as in the model.
 *  - E6 also reads `validateEnvelope` on every seed minted and sent, and that the seed's value is the
 *    store as it stood; every other envelope sent must pass `validateEnvelope` ('H.valid'). The
 *    schema version rides on the client's frame, so E6's schema clause is the world's own.
 *  - the four reducer lenses ('noEvidence', 'receiptCountsAtAdopt', 'receiptNeverCounts',
 *    'bitNotCleared') are kept as reach instruments only (the shapes 'heldOverEvidence',
 *    'evidenceCarries', 'receiptAckAcrossCut', 'receiptAckHeld'); the holder is never a lens.
 *  - a seam variant of the world, 'evidenceAfterHydrate', reads the evidence from the engine after
 *    the hydrate's replay; it is a breaking edit of the client's order, not of `op-sync.ts`.
 *  - the hunt's crash guard has a third form of this suite's own, 'welcome' (THE WIDER GUARD, below).
 *  - a trace of the schedule in words, for reports; no oracle reads it.
 *
 * Sweep sizes are the model's: 2000 random histories of 180 steps, 1500 of 70 per hunt form, 300
 * receipt histories, E2 at the end and at one crash point inside each.
 *
 * NON-COVERAGE (beyond the model's own):
 *  - F.same, F.bounded, F.snapshot: they judge the model's reducer against the model's two-pass fold;
 *    the reducer is carried here unchanged, and the model judges it.
 *  - the model's mutants and its kill tests (including the reducer's and the relay's own, such as
 *    'cutGuardThree', 'applyLosesOwn', 'noEligibility'): they break the model, not the engine.
 *  - the schema on the envelope (the engine knows none), `settle` and garbage collection, the deferred
 *    outbox (a driver is given), water in a checkpoint, a peer root write's clears, nested paths.
 *  - what this suite reaches and the model does not: real generated clears (judged by every law at
 *    their path), `validateEnvelope` on every send, the seed's value against the store.
 *
 * BREAKING EDITS (op-sync.ts, each applied alone by a scripted edit, run, restored, md5-checked; red
 * tests counted without the test of the wider guard, which is red throughout; checks as seen in the random
 * sweep's examples):
 *  - the holder not asked (the engine's own map, empty, used): 24 tests, E1.
 *  - the holder asked for the authored op but not for a generated clear: 1 test, this suite's clear
 *    pin (clear at 'a' stamped 1, not 2). SURVIVOR in every sweep: killing it there needs a root write
 *    in a fork that observed a peer sibling at a path where the own sibling is concurrent and above
 *    it (an own bump from an older fork); the generators make it too rarely.
 *  - the holder asked for the first op only (later ops and clears from the own map): 5 tests, E1.
 *  - `restore` not raising the version without a tail: 45 tests, E3.probe, E3.remint, E2.version.
 *  - `restore` not observing the clock argument: 43 tests, E4.probe.
 *  - `restore` handing envelopes to subscribers: 43 tests, H.emits only. No law here sees it (the
 *    world sends from the journal, never from the subscriber); `op-sync.journaled.spec.ts` ("a
 *    subscriber receives nothing") does.
 *  - `seed()` citing the live root siblings: 6 tests, E6.
 *  - `seed()` taking the holder's epoch: 6 tests, E6, E7, E2.version.
 *  - `seed()` keeping the old registers: 6 tests, E2.epoch, E7.
 *  - the evidence read after the hydrate's replay (seam variant): its pin, E5 and E7.
 *
 * THE WIDER GUARD:
 *  - against the model's generator, not the engine: the guarded hunt (keep form, guard
 *    'room') is red at seed 817. The welcome of gen 3 installs and is not yet durable, a replay cut
 *    moves the room to gen 4, a crash loses the gen 3 install (the guard flushes only when the lost
 *    install is of the room's current generation), a held edit v6 at 'b' is bound to gen 2 while the
 *    last welcome was gen 3, and in gen 5 it is refused 'epoch-bump' and excused as the binding case
 *    (past a replay cut that dropped a tombstone at 'b'). Every law holds; the test's claim "no
 *    excused refusal comes from a lost install" fails because its guard misses a cut between an
 *    install and the crash. The model's own run never reaches it; this world's trajectories differ
 *    (real stamps and clears). A lost install of a generation the room has left is the binding case
 *    like any lost install, so the claim belongs to the wider guard only. With the guard widened ('welcome': the durable generation is
 *    not the last welcomed one) the claim holds over the same seeds.
 *
 * OPEN: none.
 */

// ---------------------------------------------------------------- model lines 238-307: domain

type Path = '' | 'a' | 'b';
const PATHS: readonly Path[] = ['', 'a', 'b'];
const OWN = 'c';
const PEER = 'p';

type Law = 'E1' | 'E2' | 'E3' | 'E4' | 'E5' | 'E6' | 'E7' | 'H';
type Check =
  | 'E1'
  | 'E2.version'
  | 'E2.epoch'
  | 'E3.probe'
  | 'E3.contents'
  | 'E3.remint'
  | 'E4.probe'
  | 'E4.send'
  | 'E4.order'
  | 'E4.cites'
  | 'E5'
  | 'E6'
  | 'E7'
  | 'H.emits'
  | 'H.fork'
  | 'H.valid';
const lawOf = (c: Check): Law =>
  c.startsWith('H.') ? 'H' : (c.slice(0, 2) as Law);
type Policy = 'replay' | 'discard';
type Kind = 'set' | 'delete' | 'clear';

// ---------------------------------------------------------------- seam: real paths and stamps

type Key = string | number;
const REAL: { readonly [p in Path]: readonly Key[] } = {
  '': [],
  a: ['a'],
  b: ['b'],
};
const pathOf = (real: readonly Key[]): Path => {
  if (real.length === 0) return '';
  const k = real[0];
  if (real.length === 1 && (k === 'a' || k === 'b')) return k;
  throw new Error(
    `harness: real path ${JSON.stringify(real)} has no model path`,
  );
};
const ZERO: Hlc = { p: 0, l: 0 };
const hk = (h: Hlc): string => `${h.p}.${h.l}`;
const above = (a: Hlc, b: Hlc): boolean => compareHlc(a, b) > 0;
const maxHlc = (a: Hlc, b: Hlc): Hlc => (above(b, a) ? b : a);

// ---------------------------------------------------------------- model lines 309-387: records, dots, registers

type GenId = {
  readonly gen: number;
  readonly lineage: number;
  readonly index: number;
};
type Dot = { readonly origin: string; readonly hlc: Hlc };
type Op = {
  readonly path: Path;
  readonly kind: Kind;
  readonly epoch: number;
  readonly cites: readonly Dot[];
  readonly value?: unknown;
};
type Env = {
  readonly origin: string;
  readonly version: number;
  readonly stamp: Hlc;
  readonly bump: boolean;
  readonly ops: readonly Op[];
  readonly content: string;
  readonly seed?: true;
  readonly schema?: number;
  readonly real: OpEnvelope;
};
type Sib = {
  readonly origin: string;
  readonly version: number;
  readonly stamp: Hlc;
  readonly epoch: number;
  readonly kind: Kind;
  readonly value?: unknown;
};
type Regs = ReadonlyMap<Path, readonly Sib[]>;
type Evidence = ReadonlyMap<Path, number>;

type Rec =
  | { readonly k: 'write'; readonly env: Env }
  | {
      readonly k: 'seed';
      readonly env: Env;
      readonly carried: readonly number[];
    }
  | { readonly k: 'acked'; readonly version: number; readonly receipt?: true }
  | { readonly k: 'judged'; readonly version: number; readonly verdict: string }
  | {
      readonly k: 'adopted';
      readonly gen: GenId;
      readonly evidence?: Evidence;
    };
type Stored = { readonly rec: Rec; readonly group: number };

const dotOfSib = (d: Dot): string => `${d.origin}@${hk(d.hlc)}`;
/** Whether a write, or a later one of its author at its path, is among those held. */
const isBehind = (
  path: Path,
  dot: string,
  held: ReadonlySet<string>,
): boolean => {
  const [author, at] = `${path} ${dot}`.split('@');
  const [p, l] = at.split('.').map(Number);
  return [...held].some((h) => {
    const [by, stamp] = h.split('@');
    const [hp, hl] = stamp.split('.').map(Number);
    return by === author && (hp > p || (hp === p && hl >= l));
  });
};
const named = (
  ds: readonly Dot[],
  s: { readonly origin: string; readonly stamp: Hlc },
): boolean =>
  ds.some((d) => d.origin === s.origin && compareHlc(d.hlc, s.stamp) === 0);
const dotOf = (s: { readonly origin: string; readonly stamp: Hlc }): Dot => ({
  origin: s.origin,
  hlc: s.stamp,
});
const topEpoch = (sibs: readonly { readonly epoch: number }[]): number =>
  sibs.reduce((m, s) => Math.max(m, s.epoch), 0);

const applyOp = <S extends Sib>(
  sibs: readonly S[],
  next: S,
  cited: readonly Dot[],
): S[] => {
  const mine = sibs.find((s) => s.origin === next.origin);
  if (mine !== undefined && compareHlc(mine.stamp, next.stamp) >= 0)
    return [...sibs];
  return [
    ...sibs.filter((s) => s.origin !== next.origin && !named(cited, s)),
    next,
  ];
};

const sibOf = (env: Env, op: Op): Sib => ({
  origin: env.origin,
  version: env.version,
  stamp: env.stamp,
  epoch: op.epoch,
  kind: op.kind,
  ...(op.kind === 'set' ? { value: op.value } : {}),
});

// seam: the world's view of a real envelope
const envOf = (real: OpEnvelope, bump: boolean, schema?: number): Env => ({
  origin: real.origin,
  version: real.version,
  stamp: real.hlc,
  bump,
  ops: real.ops.map((o) => ({
    path: pathOf(o.path),
    kind: o.kind,
    epoch: o.epoch,
    cites: o.cites.map((c) => ({ origin: c.origin, hlc: c.hlc })),
    ...(o.kind === 'set' ? { value: o.next } : {}),
  })),
  content: JSON.stringify(real),
  ...(real.seed === true ? { seed: true as const } : {}),
  ...(schema === undefined ? {} : { schema }),
  real,
});

// ---------------------------------------------------------------- model lines 389-679: the fold, a reducer over records

// Seams: stamps are `Hlc`; the mutant branches are gone but for the four lenses (reach instruments).
type Lens =
  | 'none'
  | 'noEvidence'
  | 'receiptCountsAtAdopt'
  | 'receiptNeverCounts'
  | 'bitNotCleared';
type TailEntry = { readonly env: Env; readonly bind: GenId | null };
type Fold = {
  readonly floors: ReadonlyMap<Path, number>;
  readonly versionHigh: number;
  readonly clockHigh: Hlc;
  readonly tail: readonly TailEntry[];
  readonly resume: readonly Env[];
  readonly seed: (TailEntry & { readonly carried: readonly number[] }) | null;
  readonly gen: GenId | null;
  readonly pending: ReadonlySet<number>;
};
type At = { readonly path: Path; readonly epoch: number };
type State = {
  readonly gen: GenId | null;
  readonly changed: boolean;
  readonly evidence: readonly At[];
  readonly settled: readonly At[];
  readonly tail: readonly TailEntry[];
  readonly seed: number | null;
  readonly carried: readonly number[];
  readonly versionHigh: number;
  readonly clockHigh: Hlc;
};
const INITIAL: State = {
  gen: null,
  changed: false,
  evidence: [],
  settled: [],
  tail: [],
  seed: null,
  carried: [],
  versionHigh: 0,
  clockHigh: ZERO,
};

const raise = (xs: readonly At[], path: Path, epoch: number): At[] => {
  const old = xs.find((x) => x.path === path);
  if (old !== undefined && old.epoch >= epoch) return [...xs];
  return [...xs.filter((x) => x.path !== path), { path, epoch }];
};
const atsOf = (ev: Evidence | undefined): At[] =>
  [...(ev ?? [])].map(([path, epoch]) => ({ path, epoch }));

const leave = (s: State, v: number): State => ({
  ...s,
  tail: s.tail.filter((x) => x.env.version !== v),
  carried: s.carried.filter((c) => c !== v),
  seed: s.seed === v ? null : s.seed,
});

const step = (s: State, rec: Rec, m: Lens): State => {
  switch (rec.k) {
    case 'write':
    case 'seed': {
      const env = rec.env;
      const next: State = {
        ...s,
        versionHigh: Math.max(s.versionHigh, env.version),
        clockHigh: maxHlc(s.clockHigh, env.stamp),
        tail: [...s.tail, { env, bind: s.gen }],
      };
      if (rec.k === 'write') return next;
      return {
        ...next,
        seed: env.version,
        carried: [
          ...s.carried,
          ...rec.carried.filter((c) => !s.carried.includes(c)),
        ],
      };
    }
    case 'acked': {
      const v = rec.version;
      const x = s.tail.find((e) => e.env.version === v);
      if (x === undefined) return s;
      const out = leave(s, v);
      const receipt = rec.receipt === true;
      const skip =
        v === s.seed ||
        s.carried.includes(v) ||
        (receipt && m === 'receiptNeverCounts') ||
        (receipt && s.changed && m !== 'receiptCountsAtAdopt');
      if (skip) return out;
      return {
        ...out,
        settled: x.env.ops.reduce(
          (acc, op) => raise(acc, op.path, op.epoch),
          s.settled,
        ),
      };
    }
    case 'judged': {
      const x = s.tail.find((e) => e.env.version === rec.version);
      if (x === undefined) return s;
      return leave(s, rec.version);
    }
    case 'adopted': {
      const other = s.gen === null || rec.gen.gen !== s.gen.gen;
      const own = m === 'noEvidence' ? [] : atsOf(rec.evidence);
      if (other) {
        const bound =
          s.gen === null
            ? s.tail.map((e) => (e.bind === null ? { ...e, bind: rec.gen } : e))
            : s.tail;
        return {
          ...s,
          gen: rec.gen,
          changed: true,
          evidence: own,
          settled: [],
          tail: bound,
        };
      }
      return {
        ...s,
        gen: rec.gen,
        changed: m === 'bitNotCleared' ? s.changed : false,
      };
    }
  }
};

const reduceLog = (log: readonly Stored[], m: Lens): State =>
  log.reduce((s, { rec }) => step(s, rec, m), INITIAL);

const viewOf = (s: State): Fold => {
  const floors = new Map<Path, number>();
  const lift = (p: Path, e: number): void => {
    floors.set(p, Math.max(floors.get(p) ?? 0, e));
  };
  for (const x of [...s.evidence, ...s.settled]) lift(x.path, x.epoch);
  for (const e of s.tail) {
    const v = e.env.version;
    if (v === s.seed || s.carried.includes(v)) continue;
    for (const op of e.env.ops) lift(op.path, op.epoch);
  }
  const tail = s.tail;
  const at = tail.findIndex((x) => x.env.version === s.seed);
  const entry = at < 0 ? undefined : tail[at];
  return {
    floors,
    versionHigh: s.versionHigh,
    clockHigh: s.clockHigh,
    tail,
    resume: tail.filter((_, i) => at < 0 || i >= at).map((x) => x.env),
    seed: entry === undefined ? null : { ...entry, carried: s.carried },
    gen: s.gen,
    pending: new Set(tail.map((x) => x.env.version)),
  };
};

const foldLens = (log: readonly Stored[], m: Lens): Fold =>
  viewOf(reduceLog(log, m));

// ---------------------------------------------------------------- model lines 886-904: helpers over registers and records

const ownOf = (regs: Regs): Map<Path, number> => {
  const out = new Map<Path, number>();
  for (const [p, sibs] of regs)
    for (const s of sibs) if (s.origin === OWN) out.set(p, s.epoch);
  return out;
};

const storedHighs = (
  log: readonly Stored[],
): { version: number; stamp: Hlc } => {
  let version = 0;
  let stamp = ZERO;
  for (const { rec } of log)
    if (rec.k === 'write' || rec.k === 'seed') {
      version = Math.max(version, rec.env.version);
      stamp = maxHlc(stamp, rec.env.stamp);
    }
  return { version, stamp };
};

// ---------------------------------------------------------------- seam: the real engine in the place of model lines 906-1057

type Store = Record<string, unknown>;
const noDriver = (): { destroy(): void } => ({ destroy: () => undefined });

const checkpointOf = (regs: Regs): OpSyncCheckpoint<Store> => ({
  proto: OP_PROTO_VERSION,
  root: {},
  registers: PATHS.flatMap((p) => {
    const sibs = regs.get(p) ?? [];
    if (sibs.length === 0) return [];
    return [
      {
        path: REAL[p],
        siblings: sibs.map((s): SyncSibling => ({
          kind: s.kind,
          ...(s.kind === 'set' ? { value: s.value } : {}),
          writer: 'w-' + s.origin,
          origin: s.origin,
          hlc: s.stamp,
          epoch: s.epoch,
        })),
        water: {},
      },
    ];
  }),
  wm: {},
});

const evidenceOf = (registers: OpSyncCheckpoint['registers']): Evidence =>
  new Map(ownEpochs(registers, OWN).map((x) => [pathOf(x.path), x.epoch]));

const opsFor = (
  path: Path,
  kind: 'set' | 'delete',
  content: number,
  also?: Path,
): StoreOp[] => {
  const one = (p: Path): StoreOp =>
    p === ''
      ? { kind: 'set', path: [], next: { r: content } }
      : kind === 'delete'
        ? { kind: 'delete', path: REAL[p], prev: undefined }
        : { kind: 'set', path: REAL[p], next: content };
  const ps: Path[] =
    also === undefined || also === path ? [path] : [path, also];
  const ordered: Path[] = ps.includes('')
    ? ['', ...ps.filter((p) => p !== '')]
    : ps;
  return ordered.map(one);
};

class Client {
  private readonly store = signal<Store>({});
  private readonly sync: OpSync<Store>;
  private readonly out: OpEnvelope[] = [];

  constructor(
    now: () => number,
    floor: (p: Path) => number,
    instance: string | undefined,
    private readonly fault: (msg: string) => void,
  ) {
    this.sync = opSync(this.store, {
      writer: 'w-' + OWN,
      origin: OWN,
      ...(instance === undefined ? {} : { instance }),
      clock: createHlcClock(now),
      driver: noDriver,
      emissionFloor: (p) => floor(pathOf(p)),
    });
    this.sync.subscribe((e) => this.out.push(e));
  }

  private run(what: string, n: number, act: () => void): OpEnvelope[] {
    const from = this.out.length;
    act();
    const got = this.out.slice(from);
    if (got.length !== n)
      this.fault(
        `${what} handed ${got.length} envelopes to subscribers, not ${n}`,
      );
    return got;
  }

  private one(what: string, act: () => void): OpEnvelope {
    const env = this.run(what, 1, act).at(-1);
    if (env === undefined) throw new Error(`harness: ${what} emitted nothing`);
    return env;
  }

  frontier(): number {
    return this.sync.captureFrontier().seq;
  }

  liveDots(path: Path): string[] {
    return this.sync.liveAt(REAL[path]).map(dotOfSib);
  }

  heldDots(): Set<string> {
    const { registers } = this.sync.snapshot();
    return new Set(
      registers.flatMap((r) =>
        r.siblings.map((s) => `${pathOf(r.path)} ${dotOfSib(s)}`),
      ),
    );
  }

  holdsRegisters(): boolean {
    return this.sync.liveUnder([]).length > 0;
  }

  restore(resume: readonly Env[], versionHigh: number, clockHigh: Hlc): void {
    this.run('restore', 0, () =>
      this.sync.restore(
        resume.map((e) => e.real),
        versionHigh,
        undefined,
        above(clockHigh, ZERO) ? clockHigh : undefined,
      ),
    );
  }

  load(regs: Regs, pending: readonly Env[]): void {
    this.run('hydrate', 0, () =>
      this.sync.hydrate(
        checkpointOf(regs),
        pending.map((e) => e.real),
      ),
    );
  }

  ownShown(): Evidence {
    return evidenceOf(this.sync.snapshot().registers);
  }

  adopt(gen: GenId): void {
    this.sync.adopt(`g${gen.gen}`);
  }

  stamp(
    path: Path,
    bump: boolean,
    kind: 'set' | 'delete',
    frontier: number | 'live',
    content: number,
    also?: Path,
  ): OpEnvelope {
    const ops = opsFor(path, kind, content, also);
    const write = (): void => this.sync.emitOps(ops, { bump });
    return this.one(
      'a write',
      frontier === 'live'
        ? write
        : () => this.sync.commitScope({ seq: frontier }, write),
    );
  }

  seed(): { env: OpEnvelope; root: unknown } {
    const root = this.store();
    return { env: this.one('a seed', () => this.sync.seed()), root };
  }

  destroy(): void {
    this.sync.destroy();
  }
}

// ---------------------------------------------------------------- model lines 1059-1177: the world's types

type RSib = Sib & { readonly gen: number };
type Lowered = 'tombstone' | 'discard' | 'lineage';
type Room = {
  gen: number;
  lineage: number;
  index: number;
  replayBase: number;
  policy: Policy;
  empty: boolean;
  regs: Map<Path, RSib[]>;
  baseline: Map<Path, number>;
  receipts: Set<number>;
  lowered: Map<Path, Lowered>;
};
type C2R = { readonly k: 'env'; readonly env: Env } | { readonly k: 'snap' };
type R2C =
  | {
      readonly k: 'welcome';
      readonly gen: GenId;
      readonly replayBase: number;
      readonly policy: Policy;
      readonly empty: boolean;
      readonly regs: Regs | null;
      readonly receipts: readonly number[];
    }
  | { readonly k: 'ack'; readonly version: number }
  | { readonly k: 'refuse'; readonly version: number }
  | { readonly k: 'snapshot'; readonly gen: number; readonly regs: Regs };

type Shape =
  | 'carriedEpoch'
  | 'heldEdit'
  | 'heldBelowOwnExposed'
  | 'staleFork'
  | 'bumpRefused'
  | 'refusalBeforeSnapshot'
  | 'refusalAfterSnapshot'
  | 'crashUndurable'
  | 'versionReminted'
  | 'emptyTailReboot'
  | 'wallBack'
  | 'sameGenWelcome'
  | 'newGenReplay'
  | 'newGenDiscard'
  | 'seedAfterDeadLineage'
  | 'seedAcked'
  | 'replayedAdmittedInNewGen'
  | 'ownSiblingKeptByCut'
  | 'evidenceCarries'
  | 'heldOverEvidence'
  | 'ownTombstoneDropped'
  | 'recreateAfterDrop'
  | 'sameGenOwnLost'
  | 'upToDateWelcome'
  | 'seedPendingReboot'
  | 'plainRefusedOldGen'
  | 'lostInstallHeld'
  | 'ineligibleDiscarded'
  | 'peerDelete'
  | 'twoDeletesAtCut'
  | 'writeBeforeAdoption'
  | 'twoOpEnvelope'
  | 'twoOpRefused'
  | 'receiptAckAcrossCut'
  | 'receiptAckHeld'
  | 'generatedClear'
  | 'clearAdmitted';
type Violation = {
  readonly check: Check;
  readonly msg: string;
  readonly lowered?: Lowered | 'none';
};
type MintOp = {
  readonly path: Path;
  readonly epoch: number;
  readonly cites: readonly Dot[];
};
type Mint = {
  readonly version: number;
  readonly ops: readonly MintOp[];
  readonly stamp: Hlc;
  readonly t: number;
  readonly boot: number;
  readonly bind: GenId | null;
  readonly lost: boolean;
  readonly seed: boolean;
  ackT?: number;
  refT?: number;
  dropT?: number;
};
const mintAt = (m: Mint, p: Path): MintOp | undefined =>
  m.ops.find((o) => o.path === p);
type OldGen = {
  readonly version: number;
  readonly tombstone: boolean;
  readonly lost: boolean;
};
type Variant = 'none' | 'evidenceAfterHydrate';
type Opts = {
  readonly canBump: readonly Path[];
  readonly schema?: number;
  readonly variant?: Variant;
};

const copyRegs = (regs: ReadonlyMap<Path, readonly Sib[]>): Regs =>
  new Map(
    [...regs].map(([p, s]) => [
      p,
      s.map((x) => ({
        origin: x.origin,
        version: x.version,
        stamp: x.stamp,
        epoch: x.epoch,
        kind: x.kind,
        ...(x.kind === 'set' ? { value: x.value } : {}),
      })),
    ]),
  );
const regsKey = (regs: Regs): string =>
  PATHS.map((p) =>
    (regs.get(p) ?? [])
      .map((s) => `${s.origin}@${hk(s.stamp)}:${s.epoch}:${s.kind}`)
      .sort()
      .join(','),
  ).join('|');

// ---------------------------------------------------------------- model lines 1179-2336: the world, relay, peer, client, oracles

class World {
  readonly violations: Violation[] = [];
  readonly reached = new Set<Shape>();
  readonly acks = new Set<number>();
  readonly refusedVersions = new Set<number>();
  readonly discarded = new Set<number>();
  readonly sends: Env[] = [];
  readonly oldGen: OldGen[] = [];
  emptyRoomWrites = 0;
  e5Chances = 0;
  e5Judged = 0;
  wall = 1;

  private log: Stored[] = [];
  private durable = 0;
  private group = 0;
  private rev = 0;
  private cache: { rev: number; f: Fold } | null = null;
  private mem: State = INITIAL;
  private dur: State = INITIAL;
  private engine!: Client;
  private skew = 0;
  private forks: number[] = [];
  // what was held as each fork opened and no write replaced since: what the fork may still cite
  private seen = new Map<number, ReadonlySet<string>>();
  /** What a checkpoint was without. */
  private leftOut = new Set<string>();
  private welcomed = false;
  private connected = false;
  private installed = false;
  private installEnd = 0;
  private sentOnConn = new Set<number>();
  private loaded: { gen: number; key: string } | null = null;
  private readonly recordedAt = new Map<number, number>();

  private room: Room;
  private genCounter = 1;
  private lineageCounter = 1;
  private c2r: C2R[] = [];
  private r2c: R2C[] = [];
  private peerClock = 0;
  private peerVersion = 0;
  private content = 0;
  private peerContent = 0;
  private readonly canBump: ReadonlySet<Path>;
  private readonly variant: Variant;

  private t = 0;
  private readonly installs: { gen: GenId; at: number }[] = [];
  private lastWelcomeGen: GenId | null = null;
  private installLost = false;
  private readonly firstInstall = new Map<number, number>();
  private lastWelcome: { gen: number; regs: Regs } | null = null;
  private readonly loadTs: number[] = [];
  private readonly relayRefused = new Map<number, readonly Path[]>();
  private readonly receiptPaths = new Set<string>();
  private readonly refusalSeen = new Map<number, number[]>();
  private readonly lastSentBoot = new Map<number, number>();
  private readonly boots: { start: number }[] = [];
  private readonly drops: {
    path: Path;
    lineage: number;
    index: number;
  }[] = [];
  private readonly droppedOwn = new Map<Path, { epoch: number; t: number }>();
  private readonly sentContent = new Map<number, string>();
  private readonly sentStamp = new Map<string, number>();
  private readonly sentEnv = new Map<number, Env>();
  private readonly mints = new Map<number, Mint>();
  private readonly everMinted = new Set<number>();
  private readonly refusals: { path: Path; t: number }[] = [];
  private lastSnap: { t: number; regs: Regs } | null = null;
  private bootSnap: { t: number; regs: Regs } | null = null;
  private readonly replayedFrom = new Map<number, number>();
  private readonly ownDot = new Map<string, number>();
  private readonly received: { version: number; stamp: Hlc }[] = [];
  private readonly sendTs = new Map<number, number>();
  private witness = new Map<
    Path,
    Map<string, { stamp: Hlc; epoch: number; kind: Kind }>
  >();
  readonly e7 = { both: 0, historyOnly: 0, registersOnly: 0 };
  // the schedule in words, for a finding's report
  readonly trace: string[] = [];
  private note(s: string): void {
    this.trace.push(`t${this.t} ${s}`);
  }

  constructor(private readonly opts: Opts) {
    this.canBump = new Set(opts.canBump);
    this.variant = opts.variant ?? 'none';
    this.room = this.newRoom(1, false, 1);
    this.boot();
    this.probe();
  }

  // -------------------------------------------------- client

  write(
    path: Path,
    bump: boolean,
    view: 'live' | number = 'live',
    kind: 'set' | 'delete' = 'set',
    also?: Path,
  ): Env {
    const held = !this.welcomed;
    const frontier: number | 'live' = held
      ? this.forks[0]!
      : view === 'live'
        ? 'live'
        : this.forks[Math.min(view, this.forks.length - 1)]!;
    if (held) {
      this.reached.add('heldEdit');
      if (this.installLost) this.reached.add('lostInstallHeld');
    } else if (view !== 'live') this.reached.add('staleFork');
    const ownInRoom = new Map(
      PATHS.map((p) => [
        p,
        this.room.regs.get(p)?.find((s) => s.origin === OWN),
      ]),
    );
    const liveBefore = new Map(
      PATHS.map((p) => [p, this.engine.liveDots(p)] as const),
    );
    const env = envOf(
      this.engine.stamp(path, bump, kind, frontier, ++this.content, also),
      bump,
    );
    if (frontier !== 'live') this.checkFork(env, frontier, liveBefore);
    for (const op of env.ops) {
      const mine = ownInRoom.get(op.path);
      if (
        frontier !== 'live' &&
        mine &&
        mine.epoch > 0 &&
        !named(op.cites, mine)
      ) {
        this.reached.add('heldBelowOwnExposed');
        const writesOnly =
          foldLens(this.log, 'noEvidence').floors.get(op.path) ?? 0;
        if (
          writesOnly < mine.epoch &&
          op.epoch >= mine.epoch &&
          this.firstInstall.has(this.room.gen)
        )
          this.reached.add(held ? 'heldOverEvidence' : 'evidenceCarries');
      }
      if (!bump && op.epoch > 0 && op.cites.some((d) => d.origin === PEER))
        this.reached.add('carriedEpoch');
      if (op.kind === 'clear') this.reached.add('generatedClear');
      this.reachReceipts(op, bump, held, mine);
    }
    this.note(
      `mint v${env.version}${held ? ' held' : frontier === 'live' ? '' : ' fork'}${bump ? ' bump' : ''} ${env.ops.map((o) => `${o.path || 'root'}:${o.kind}@${o.epoch}[${o.cites.map((d) => this.dotName(d)).join(' ')}]`).join(' ')} journal gen ${this.fold().gen?.gen ?? '-'}`,
    );
    this.minted(env);
    this.submit([{ k: 'write', env }]);
    const t = ++this.t;
    const snapT = this.lastSnap?.t ?? -1;
    for (const op of env.ops)
      if (this.refusals.some((x) => x.path === op.path && x.t > snapT))
        this.reached.add('refusalBeforeSnapshot');
    for (const op of env.ops) this.checkE5(env, op, t, frontier !== 'live');
    this.mints.set(env.version, this.mintOf(env, t));
    return env;
  }

  private checkFork(
    env: Env,
    frontier: number,
    live: ReadonlyMap<Path, readonly string[]>,
  ): void {
    const seen = this.seen.get(frontier);
    for (const op of env.ops) {
      const want =
        live.get(op.path)?.filter((d) => seen && isBehind(op.path, d, seen)) ??
        [];
      const cited = op.cites.map(dotOfSib);
      if (want.sort().join() !== cited.sort().join())
        this.fail(
          'H.fork',
          `v${env.version} at ${op.path || 'root'} in a fork cites [${cited.join(' ')}], it had seen [${want.join(' ')}] of what is live`,
        );
    }
  }

  private loadIn(regs: Regs, pending: readonly Env[]): void {
    const before = this.engine.heldDots();
    for (const [at, dots] of this.seen)
      this.seen.set(
        at,
        new Set([...dots].filter((d) => before.has(d) || this.leftOut.has(d))),
      );
    this.engine.load(regs, pending);
    const held = this.engine.heldDots();
    for (const d of before) if (!held.has(d)) this.leftOut.add(d);
  }

  fork(): number {
    this.seen.set(this.engine.frontier(), this.engine.heldDots());
    this.forks.push(this.engine.frontier());
    return this.forks.length - 1;
  }

  flush(): boolean {
    if (this.durable >= this.log.length) return false;
    const end = lastOfGroup(this.log, this.durable) + 1;
    for (const { rec } of this.log.slice(this.durable, end))
      this.dur = step(this.dur, rec, 'none');
    this.durable = end;
    this.rev++;
    this.probe();
    return true;
  }

  flushAll(): void {
    while (this.flush());
  }

  send(): boolean {
    if (!this.connected || !this.installed || this.installEnd > this.durable)
      return false;
    const f = this.fold();
    const cands: readonly TailEntry[] = f.seed ? [f.seed] : f.tail;
    const next = cands.find((c) => !this.sentOnConn.has(c.env.version));
    if (next === undefined) return false;
    if ((this.recordedAt.get(next.env.version) ?? Infinity) >= this.durable)
      return false;
    const env = next.env;
    this.sentOnConn.add(env.version);
    this.c2r.push({ k: 'env', env });
    this.sends.push(env);
    this.sentEnv.set(env.version, env);
    if (!this.sendTs.has(env.version)) this.sendTs.set(env.version, ++this.t);
    this.lastSentBoot.set(env.version, this.boots.length - 1);
    const reason = validateEnvelope(env.real);
    if (reason !== null)
      this.fail(
        env.seed === true ? 'E6' : 'H.valid',
        `v${env.version} sent fails validateEnvelope: ${reason}`,
      );
    const c0 = this.sentContent.get(env.version);
    if (c0 !== undefined && c0 !== env.content)
      this.fail(
        'E3.contents',
        `version ${env.version} sent with contents ${c0} and ${env.content}`,
      );
    this.sentContent.set(env.version, env.content);
    const v0 = this.sentStamp.get(hk(env.stamp));
    if (v0 !== undefined && v0 !== env.version)
      this.fail(
        'E4.send',
        `stamp ${hk(env.stamp)} sent for versions ${v0} and ${env.version}`,
      );
    this.sentStamp.set(hk(env.stamp), env.version);
    return true;
  }

  snap(): boolean {
    if (!this.connected || !this.installed) return false;
    this.c2r.push({ k: 'snap' });
    return true;
  }

  recv(): boolean {
    const msg = this.r2c.shift();
    if (msg === undefined) return false;
    const t = ++this.t;
    if (msg.k === 'welcome') this.onWelcome(msg, t);
    else if (msg.k === 'ack') this.onAck(msg.version, t);
    else if (msg.k === 'refuse') this.onRefuse(msg.version, t);
    else this.onSnapshot(msg.gen, msg.regs, t);
    return true;
  }

  crash(back = 0): void {
    this.note(
      `crash: ${this.log.length - this.durable} records not durable lost, durable gen ${this.dur.gen?.gen ?? '-'}, room gen ${this.room.gen}`,
    );
    if (this.durable < this.log.length) this.reached.add('crashUndurable');
    this.log = this.log.slice(0, this.durable);
    this.mem = this.dur;
    this.rev++;
    for (const [v, at] of [...this.recordedAt])
      if (at >= this.log.length) this.recordedAt.delete(v);
    const kept = new Set<number>();
    const answered = new Set<number>();
    for (const { rec } of this.log) {
      if (rec.k === 'write' || rec.k === 'seed') kept.add(rec.env.version);
      if (rec.k === 'acked' || rec.k === 'judged') answered.add(rec.version);
    }
    for (const [v, m] of [...this.mints]) {
      if (!kept.has(v)) this.mints.delete(v);
      else if (!answered.has(v)) {
        delete m.ackT;
        delete m.refT;
        delete m.dropT;
      }
    }
    const before = this.installs.length;
    while (
      this.installs.length > 0 &&
      this.installs[this.installs.length - 1]!.at >= this.log.length
    )
      this.installs.pop();
    if (this.installs.length < before) this.installLost = true;
    this.skew = Math.min(this.wall, this.skew + back);
    if (this.clientWall() <= storedHighs(this.log).stamp.p)
      this.reached.add('wallBack');
    this.dropConnection();
    this.boot();
  }

  // -------------------------------------------------- connection and relay

  connect(): boolean {
    if (this.connected) return false;
    this.connected = true;
    this.installed = false;
    this.c2r = [];
    const room = this.room;
    const upToDate =
      !room.empty &&
      this.loaded !== null &&
      this.loaded.gen === room.gen &&
      this.loaded.key === regsKey(room.regs);
    const regs = upToDate || room.empty ? null : copyRegs(room.regs);
    this.r2c = [
      {
        k: 'welcome',
        gen: { gen: room.gen, lineage: room.lineage, index: room.index },
        replayBase: room.replayBase,
        policy: room.policy,
        empty: room.empty,
        regs,
        receipts: [...room.receipts],
      },
    ];
    return true;
  }

  disconnect(): boolean {
    if (!this.connected) return false;
    this.dropConnection();
    return true;
  }

  cut(policy: Policy): boolean {
    if (this.room.empty || this.fold().seed !== null) return false;
    const room = this.room;
    const t = ++this.t;
    this.note(`${policy} cut: room gen ${room.gen} to ${this.genCounter + 1}`);
    room.gen = ++this.genCounter;
    room.index++;
    room.policy = policy;
    this.witnessCut(policy);
    if (policy === 'replay') {
      for (const p of PATHS) {
        const sibs = room.regs.get(p) ?? [];
        const deletes = sibs.filter((s) => s.kind === 'delete').length;
        if (deletes >= 2) this.reached.add('twoDeletesAtCut');
        if (
          p === '' ||
          sibs.length === 0 ||
          sibs.some((s) => s.kind === 'set') ||
          deletes >= 2
        )
          continue;
        const own = sibs.find((s) => s.origin === OWN);
        if (own !== undefined) {
          this.reached.add('ownTombstoneDropped');
          this.droppedOwn.set(p, { epoch: own.epoch, t });
        }
        this.drops.push({ path: p, lineage: room.lineage, index: room.index });
        room.lowered.set(p, 'tombstone');
        room.regs.delete(p);
        room.baseline.delete(p);
      }
      for (const sibs of room.regs.values())
        if (sibs.some((s) => s.origin === OWN))
          this.reached.add('ownSiblingKeptByCut');
    } else {
      room.replayBase = room.index;
      const seed = new Map<Path, RSib[]>();
      for (const [p, sibs] of room.regs) {
        const peer = sibs.filter((s) => s.origin !== OWN);
        if (peer.length > 0) seed.set(p, peer);
      }
      if (!(seed.get('') ?? []).some((s) => s.kind === 'set')) {
        this.peerClock = Math.max(this.peerClock + 1, this.wall);
        seed.set('', [
          ...(seed.get('') ?? []),
          {
            origin: PEER,
            version: ++this.peerVersion,
            stamp: { p: this.peerClock, l: 0 },
            epoch: 0,
            kind: 'set',
            value: { p: ++this.peerContent },
            gen: room.gen,
          },
        ]);
      }
      const baseline = new Map([...seed].map(([p, s]) => [p, topEpoch(s)]));
      for (const p of PATHS)
        if ((baseline.get(p) ?? 0) < (room.baseline.get(p) ?? 0))
          room.lowered.set(p, 'discard');
      room.regs = seed;
      room.baseline = baseline;
    }
    this.dropConnection();
    return true;
  }

  evict(): boolean {
    if (this.fold().seed !== null) return false;
    ++this.t;
    this.room = this.newRoom(++this.genCounter, true, ++this.lineageCounter);
    this.witness = new Map();
    this.dropConnection();
    return true;
  }

  peer(
    path: Path,
    bump: boolean,
    jump = 0,
    kind: 'set' | 'delete' = 'set',
  ): boolean {
    if (this.room.empty) return false;
    const sibs = this.room.regs.get(path) ?? [];
    this.peerClock = Math.max(this.peerClock + 1, this.wall) + jump;
    const k = path === '' ? 'set' : kind;
    if (k === 'delete') this.reached.add('peerDelete');
    const token = ++this.peerContent;
    const sib: RSib = {
      origin: PEER,
      version: ++this.peerVersion,
      stamp: { p: this.peerClock, l: 0 },
      epoch: topEpoch(sibs) + (bump ? 1 : 0),
      kind: k,
      ...(k === 'set' ? { value: path === '' ? { p: token } : token } : {}),
      gen: this.room.gen,
    };
    const cites = sibs.map(dotOf);
    this.witnessAdmit(path, sib, cites);
    this.room.regs.set(path, applyOp(sibs, sib, cites));
    this.raiseBaseline(path, sib.epoch);
    return true;
  }

  relay(): boolean {
    const msg = this.c2r.shift();
    if (msg === undefined) return false;
    const room = this.room;
    if (msg.k === 'snap') {
      this.r2c.push({
        k: 'snapshot',
        gen: room.gen,
        regs: copyRegs(room.regs),
      });
      return true;
    }
    const env = msg.env;
    this.checkE4(env);
    if (room.receipts.has(env.version)) {
      this.r2c.push({ k: 'ack', version: env.version });
      return true;
    }
    if (env.seed === true && !room.empty)
      throw new Error('harness: a seed reached a room that is not empty');
    if (env.seed !== true && room.empty) {
      this.emptyRoomWrites++;
      return true;
    }
    const over = env.ops.filter(
      (op) =>
        op.epoch > (room.baseline.get(op.path) ?? 0) &&
        !this.canBump.has(op.path),
    );
    if (over.length > 0) {
      this.note(
        `relay refuses v${env.version} at ${over.map((o) => `${o.path || 'root'}@${o.epoch} over ${room.baseline.get(o.path) ?? 0}`).join(' ')}`,
      );
      this.r2c.push({ k: 'refuse', version: env.version });
      if (env.ops.length > 1) this.reached.add('twoOpRefused');
      if (!env.bump) for (const op of over) this.checkE7(env, op.path);
      this.relayRefused.set(
        env.version,
        over.map((op) => op.path),
      );
      return true;
    }
    if (env.ops.length > 1) this.reached.add('twoOpEnvelope');
    for (const op of env.ops) {
      const sibs = room.regs.get(op.path) ?? [];
      const own = this.witness.get(op.path)?.get(OWN);
      if (op.kind === 'clear') this.reached.add('clearAdmitted');
      if (
        own !== undefined &&
        above(env.stamp, own.stamp) &&
        op.epoch < own.epoch
      )
        this.fail(
          'E1',
          `v${env.version} admitted at ${op.path || 'root'} (${op.kind}) epoch ${op.epoch}, replacing own stamp ${hk(own.stamp)} at ${own.epoch}`,
        );
      this.witnessAdmit(op.path, sibOf(env, op), op.cites);
      const pre = this.mints.get(env.version);
      if (pre !== undefined && pre.bind === null && !pre.seed)
        this.reached.add('writeBeforeAdoption');
      const drop = this.droppedOwn.get(op.path);
      const mintT = this.mints.get(env.version)?.t;
      if (
        drop !== undefined &&
        drop.epoch > 0 &&
        mintT !== undefined &&
        mintT > drop.t &&
        !env.bump
      )
        this.reached.add('recreateAfterDrop');
      room.regs.set(
        op.path,
        applyOp(sibs, { ...sibOf(env, op), gen: room.gen }, op.cites),
      );
      this.raiseBaseline(op.path, op.epoch);
    }
    if (env.seed === true) room.empty = false;
    this.note(`relay admits v${env.version} in gen ${room.gen}`);
    const from = this.replayedFrom.get(env.version);
    if (from !== undefined && from !== room.gen)
      this.reached.add('replayedAdmittedInNewGen');
    this.relayRefused.delete(env.version);
    room.receipts.add(env.version);
    this.r2c.push({ k: 'ack', version: env.version });
    return true;
  }

  settle(): void {
    for (let i = 0; i < 100000; i++) {
      if (this.flush() || this.send() || this.relay() || this.recv()) continue;
      return;
    }
    throw new Error('harness: settle did not settle');
  }

  sentAt(version: number): Env | undefined {
    return this.sentEnv.get(version);
  }

  roomGen(): number {
    return this.room.gen;
  }

  sentT(version: number): number | undefined {
    return this.sendTs.get(version);
  }

  firstInstallT(): number | undefined {
    return Math.min(...this.firstInstall.values());
  }

  stored(): readonly Stored[] {
    return this.log;
  }

  roomHoldsOwn(path: Path): boolean {
    return (this.room.regs.get(path) ?? []).some((s) => s.origin === OWN);
  }

  installLagsRoom(): boolean {
    const g = this.dur.gen;
    return this.firstInstall.has(this.room.gen) && g?.gen !== this.room.gen;
  }

  installLagsWelcome(): boolean {
    const g = this.lastWelcomeGen;
    return g !== null && this.dur.gen?.gen !== g.gen;
  }

  refresh(): void {
    if (
      !this.connected ||
      !this.installed ||
      this.c2r.length > 0 ||
      this.r2c.length > 0
    ) {
      this.disconnect();
      this.connect();
      this.recv();
    }
    this.snap();
    this.relay();
    this.recv();
  }

  // seam: a fresh real engine resumed from the durable fold, its clock at wall 0
  private probeEngine(): { e: Client; frontier: number; f: Fold } {
    const f = viewOf(this.dur);
    const e = new Client(
      () => 0,
      (p) => f.floors.get(p) ?? 0,
      undefined,
      (msg) => this.fail('H.emits', msg),
    );
    const frontier = e.frontier();
    e.restore(f.resume, f.versionHigh, f.clockHigh);
    return { e, frontier, f };
  }

  probeEpoch(path: Path): number {
    const { e, frontier } = this.probeEngine();
    const x = envOf(e.stamp(path, false, 'set', frontier, -1), false);
    e.destroy();
    return x.ops.find((o) => o.path === path)!.epoch;
  }

  // -------------------------------------------------- internals

  private newRoom(gen: number, empty: boolean, lineage: number): Room {
    return {
      gen,
      lineage,
      index: 0,
      replayBase: 0,
      policy: 'replay',
      empty,
      regs: new Map(),
      baseline: new Map(),
      receipts: new Set(),
      lowered: new Map(PATHS.map((p) => [p, 'lineage'])),
    };
  }

  private raiseBaseline(path: Path, epoch: number): void {
    this.room.baseline.set(
      path,
      Math.max(this.room.baseline.get(path) ?? 0, epoch),
    );
  }

  private dropConnection(): void {
    this.connected = false;
    this.installed = false;
    this.c2r = [];
    this.r2c = [];
  }

  private clientWall(): number {
    return Math.max(0, this.wall - this.skew);
  }

  private fold(): Fold {
    if (this.cache?.rev !== this.rev)
      this.cache = { rev: this.rev, f: viewOf(this.mem) };
    return this.cache.f;
  }

  private boot(): void {
    this.boots.push({ start: ++this.t });
    if (this.boots.length > 1) this.engine.destroy();
    const f = this.fold();
    this.engine = new Client(
      () => this.clientWall(),
      (p) => this.fold().floors.get(p) ?? 0,
      f.gen === null ? undefined : `g${f.gen.gen}`,
      (msg) => this.fail('H.emits', msg),
    );
    this.forks = [this.engine.frontier()];
    this.seen = new Map([[this.engine.frontier(), new Set<string>()]]);
    this.leftOut = new Set();
    this.loaded = null;
    this.bootSnap = null;
    if (f.tail.length === 0 && f.versionHigh > 0)
      this.reached.add('emptyTailReboot');
    if (f.seed !== null && f.seed.carried.length > 0)
      this.reached.add('seedPendingReboot');
    this.engine.restore(f.resume, f.versionHigh, f.clockHigh);
    this.welcomed = false;
  }

  private submit(recs: readonly Rec[]): void {
    const group = ++this.group;
    for (const rec of recs) {
      if (rec.k === 'write' || rec.k === 'seed')
        this.recordedAt.set(rec.env.version, this.log.length);
      this.mem = step(this.mem, rec, 'none');
      this.log.push({ rec, group });
    }
    this.rev++;
  }

  private minted(env: Env): void {
    if (this.everMinted.has(env.version)) this.reached.add('versionReminted');
    this.everMinted.add(env.version);
    this.ownDot.set(hk(env.stamp), env.version);
    if (this.sentContent.has(env.version))
      this.fail('E3.remint', `v${env.version} was sent and is minted again`);
  }

  private reachReceipts(
    op: Op,
    bump: boolean,
    held: boolean,
    mine: Sib | undefined,
  ): void {
    const at = (m: Lens): number =>
      foldLens(this.log, m).floors.get(op.path) ?? 0;
    if (!bump && this.receiptPaths.has(`other:${op.path}`)) {
      const lifted = at('receiptCountsAtAdopt');
      if (lifted > op.epoch && lifted > (this.room.baseline.get(op.path) ?? 0))
        this.reached.add('receiptAckAcrossCut');
    }
    if (
      held &&
      op.epoch > 0 &&
      mine?.epoch === op.epoch &&
      this.receiptPaths.has(`same:${op.path}`) &&
      at('receiptNeverCounts') < op.epoch &&
      at('bitNotCleared') < op.epoch
    )
      this.reached.add('receiptAckHeld');
  }

  private mintOf(env: Env, t: number): Mint {
    const bind = this.installs[this.installs.length - 1]?.gen ?? null;
    return {
      version: env.version,
      ops: env.ops.map((o) => ({
        path: o.path,
        epoch: o.epoch,
        cites: o.cites,
      })),
      stamp: env.stamp,
      t,
      boot: this.boots.length - 1,
      bind,
      lost: bind !== null && this.lastWelcomeGen?.gen !== bind.gen,
      seed: env.seed === true,
    };
  }

  private bindOf(m: Mint): GenId | null {
    return m.bind ?? this.installs[0]?.gen ?? null;
  }

  dotName(d: Dot): string {
    return d.origin === OWN
      ? `${OWN}#${this.ownDot.get(hk(d.hlc)) ?? `?${hk(d.hlc)}`}`
      : `${d.origin}@${hk(d.hlc)}`;
  }

  private ackSeen(version: number, t: number): void {
    this.acks.add(version);
    const m = this.mints.get(version);
    if (m !== undefined && m.ackT === undefined) m.ackT = t;
  }

  private installed_(gen: GenId, at: number): void {
    this.installs.push({ gen, at });
    this.installLost = false;
  }

  private continues(x: TailEntry, w: Extract<R2C, { k: 'welcome' }>): boolean {
    return (
      x.bind !== null &&
      x.bind.lineage === w.gen.lineage &&
      x.bind.index >= w.replayBase
    );
  }

  private onWelcome(w: Extract<R2C, { k: 'welcome' }>, t: number): void {
    const f = this.fold();
    this.note(
      `welcome gen ${w.gen.gen} (lineage ${w.gen.lineage}, index ${w.gen.index}, base ${w.replayBase}, ${w.empty ? 'empty' : w.regs === null ? 'up to date' : 'snapshot'}, receipts ${w.receipts.join(',')}) over journal gen ${f.gen?.gen ?? '-'}`,
    );
    this.engine.adopt(w.gen);
    this.installed = true;
    this.welcomed = true;
    this.sentOnConn = new Set();
    this.lastWelcomeGen = w.gen;
    if (!this.firstInstall.has(w.gen.gen)) this.firstInstall.set(w.gen.gen, t);
    if (w.empty) {
      this.lastSnap = null;
      this.bootSnap = null;
      this.loaded = null;
      this.loadTs.push(t);
      if (f.seed !== null) {
        const at = this.log.length;
        this.submit([{ k: 'adopted', gen: w.gen }]);
        this.installed_(w.gen, at);
        this.loadIn(new Map(), this.fold().resume);
      } else {
        if (
          [...f.floors.values()].some((e) => e > 0) ||
          this.engine.holdsRegisters()
        )
          this.reached.add('seedAfterDeadLineage');
        const minted = this.engine.seed();
        const env = envOf(minted.env, false, this.opts.schema);
        this.checkE6(env, minted.root);
        this.minted(env);
        const carried = f.tail.map((x) => x.env.version);
        const at = this.log.length + 1;
        this.submit([
          { k: 'seed', env, carried },
          { k: 'adopted', gen: w.gen },
        ]);
        this.installed_(w.gen, at);
        this.mints.set(env.version, this.mintOf(env, ++this.t));
      }
      this.installEnd = this.log.length;
      return;
    }
    const newGen = f.gen !== null && w.gen.gen !== f.gen.gen;
    if (f.gen !== null && !newGen) this.reached.add('sameGenWelcome');
    if (newGen)
      this.reached.add(
        w.policy === 'replay' ? 'newGenReplay' : 'newGenDiscard',
      );
    if (w.regs === null) this.reached.add('upToDateWelcome');
    else {
      const prev = this.lastWelcome;
      if (prev !== null && prev.gen === w.gen.gen)
        for (const [p, e] of ownOf(prev.regs))
          if (e > 0 && !ownOf(w.regs).has(p))
            this.reached.add('sameGenOwnLost');
      this.lastWelcome = { gen: w.gen.gen, regs: w.regs };
    }
    const receipts = new Set(w.receipts);
    for (const m of this.mints.values()) {
      const b = this.bindOf(m);
      if (
        b !== null &&
        !receipts.has(m.version) &&
        m.ackT === undefined &&
        m.refT === undefined &&
        b.gen !== w.gen.gen &&
        (b.lineage !== w.gen.lineage || b.index < w.replayBase)
      )
        m.dropT ??= t;
    }
    const rest: Rec[] = [];
    const done = new Set<number>();
    for (const x of f.tail) {
      const v = x.env.version;
      if (done.has(v)) continue;
      if (receipts.has(v)) {
        rest.push({ k: 'acked', version: v, receipt: true });
        done.add(v);
        this.ackSeen(v, t);
        for (const op of x.env.ops)
          this.receiptPaths.add(
            `${f.gen === null || newGen ? 'other' : 'same'}:${op.path}`,
          );
        if (f.seed?.env.version === v)
          for (const c of f.seed.carried) {
            rest.push({ k: 'acked', version: c, receipt: true });
            done.add(c);
            this.ackSeen(c, t);
          }
      } else if (newGen && !this.continues(x, w)) {
        rest.push({ k: 'judged', version: v, verdict: 'discarded' });
        done.add(v);
        this.discarded.add(v);
        if (w.policy === 'replay') this.reached.add('ineligibleDiscarded');
      } else if (f.gen !== null) {
        this.replayedFrom.set(v, f.gen.gen);
      }
    }
    // seam: the own evidence is ownEpochs of the real checkpoint, read before the hydrate; the
    // variant reads it from the engine after the hydrate's replay
    let evidence: Evidence | undefined;
    const after = this.variant === 'evidenceAfterHydrate' && w.regs !== null;
    if (w.regs !== null) {
      if (after) {
        this.loadIn(
          w.regs,
          f.resume.filter((e) => !done.has(e.version)),
        );
        evidence = this.engine.ownShown();
      } else evidence = evidenceOf(checkpointOf(w.regs).registers);
    }
    const at = this.log.length;
    this.submit([
      evidence === undefined
        ? { k: 'adopted', gen: w.gen }
        : { k: 'adopted', gen: w.gen, evidence },
      ...rest,
    ]);
    this.installed_(w.gen, at);
    this.installEnd = this.log.length;
    if (w.regs !== null) {
      if (!after) this.loadIn(w.regs, this.fold().resume);
      this.loaded = { gen: w.gen.gen, key: regsKey(w.regs) };
      this.loadTs.push(t);
      this.lastSnap = { t, regs: w.regs };
      this.bootSnap = this.lastSnap;
    }
  }

  private onAck(version: number, t: number): void {
    const f = this.fold();
    if (!f.pending.has(version)) return;
    const recs: Rec[] = [{ k: 'acked', version }];
    this.ackSeen(version, t);
    if (f.seed?.env.version === version) {
      this.reached.add('seedAcked');
      for (const c of f.seed.carried) {
        recs.push({ k: 'acked', version: c });
        this.ackSeen(c, t);
      }
    }
    this.submit(recs);
  }

  private onRefuse(version: number, t: number): void {
    this.refusalSeen.set(version, [
      ...(this.refusalSeen.get(version) ?? []),
      t,
    ]);
    const f = this.fold();
    if (!f.pending.has(version)) return;
    this.submit([{ k: 'judged', version, verdict: 'epoch-bump' }]);
    this.reached.add('bumpRefused');
    this.refusedVersions.add(version);
    const env = this.sentEnv.get(version);
    for (const op of env?.ops ?? []) this.refusals.push({ path: op.path, t });
    const m = this.mints.get(version);
    if (m !== undefined) m.refT = t;
  }

  private onSnapshot(gen: number, regs: Regs, t: number): void {
    this.loadIn(regs, this.fold().resume);
    this.loaded = { gen, key: regsKey(regs) };
    this.loadTs.push(t);
    this.lastSnap = { t, regs };
    this.bootSnap = this.lastSnap;
  }

  private fail(check: Check, msg: string, lowered?: Lowered | 'none'): void {
    this.violations.push({
      check,
      msg,
      ...(lowered === undefined ? {} : { lowered }),
    });
  }

  private seededBetween(from: number, to: number): boolean {
    for (const m of this.mints.values())
      if (m.seed && m.t > from && m.t < to) return true;
    return false;
  }

  private checkE5(env: Env, op: Op, t: number, fork: boolean): void {
    const p = op.path;
    const any = this.lastSnap;
    if (any !== null && this.refusals.some((x) => x.path === p && x.t < any.t))
      this.e5Chances++;
    const snap = this.bootSnap;
    if (snap === null) return;
    if (!this.refusals.some((x) => x.path === p && x.t < snap.t)) return;
    if (this.refusals.some((x) => x.path === p && x.t > snap.t)) return;
    this.e5Judged++;
    const prior = [...this.mints.values()]
      .filter((m) => mintAt(m, p) !== undefined && m.t < t)
      .sort((x, y) => x.t - y.t);
    let reg: { origin: string; stamp: Hlc; epoch: number }[] = (
      snap.regs.get(p) ?? []
    ).map((s) => ({ origin: s.origin, stamp: s.stamp, epoch: s.epoch }));
    for (const m of prior) {
      if (m.refT !== undefined || m.dropT !== undefined) continue;
      if (this.seededBetween(m.t, t)) continue;
      if (m.t < snap.t && m.ackT !== undefined && m.ackT <= snap.t) continue;
      const o = mintAt(m, p)!;
      reg = reg.filter((s) => !named(o.cites, s));
      const same = reg.find((s) => s.origin === OWN);
      if (same !== undefined && compareHlc(same.stamp, m.stamp) >= 0) continue;
      reg = [
        ...reg.filter((s) => s.origin !== OWN),
        { origin: OWN, stamp: m.stamp, epoch: o.epoch },
      ];
    }
    const expected = topEpoch(reg) + (env.bump ? 1 : 0);
    this.reached.add('refusalAfterSnapshot');
    if (fork ? op.epoch > expected : op.epoch !== expected)
      this.fail(
        'E5',
        `v${env.version} at ${p || 'root'} (${op.kind})${fork ? ' in a fork' : ''}${env.bump ? ' bumped' : ''} after the snapshot stamped ${op.epoch}, live siblings give ${expected}`,
      );
  }

  // seam: the real envelope's shape, its validation, and the store as it stood before the seed
  private checkE6(env: Env, root: unknown): void {
    const op = env.real.ops[0];
    const ok =
      env.real.seed === true &&
      env.real.ops.length === 1 &&
      op !== undefined &&
      op.kind === 'set' &&
      op.path.length === 0 &&
      op.cites.length === 0 &&
      op.epoch === 0 &&
      JSON.stringify(op.next) === JSON.stringify(root) &&
      validateEnvelope(env.real) === null &&
      env.schema === this.opts.schema;
    if (!ok)
      this.fail(
        'E6',
        `seed v${env.version} has shape ${JSON.stringify(env.real)}`,
      );
  }

  private witnessAdmit(path: Path, s: Sib, cites: readonly Dot[]): void {
    const reg = this.witness.get(path) ?? new Map();
    const prev = reg.get(s.origin);
    if (prev !== undefined && compareHlc(prev.stamp, s.stamp) >= 0) return;
    for (const [o, x] of [...reg])
      if (cites.some((d) => d.origin === o && compareHlc(d.hlc, x.stamp) === 0))
        reg.delete(o);
    reg.set(s.origin, { stamp: s.stamp, epoch: s.epoch, kind: s.kind });
    this.witness.set(path, reg);
  }

  private witnessCut(policy: Policy): void {
    for (const [p, reg] of [...this.witness]) {
      if (policy === 'discard') reg.delete(OWN);
      else if (p !== '') {
        const kinds = [...reg.values()].map((x) => x.kind);
        if (
          !kinds.includes('set') &&
          kinds.filter((k) => k === 'delete').length < 2
        )
          reg.clear();
      }
      if (reg.size === 0) this.witness.delete(p);
    }
  }

  private checkE4(env: Env): void {
    for (const r of this.received)
      if (r.version < env.version && compareHlc(r.stamp, env.stamp) >= 0) {
        this.fail(
          'E4.order',
          `v${env.version} stamped ${hk(env.stamp)}, own v${r.version} received earlier at ${hk(r.stamp)}`,
        );
        break;
      }
    this.received.push({ version: env.version, stamp: env.stamp });
    for (const op of env.ops)
      for (const d of op.cites)
        if (compareHlc(d.hlc, env.stamp) >= 0)
          this.fail(
            'E4.cites',
            `v${env.version} stamped ${hk(env.stamp)} cites ${d.origin}@${hk(d.hlc)}`,
          );
  }

  private settledAt(m: Mint): number | undefined {
    const ts = [m.ackT, m.refT, m.dropT].filter(
      (x): x is number => x !== undefined,
    );
    return ts.length === 0 ? undefined : Math.min(...ts);
  }

  private excuseByRegisters(x: Mint, path: Path): boolean {
    const start = this.boots[x.boot]!.start;
    let live: Mint | undefined;
    for (const m of this.mints.values()) {
      if (
        mintAt(m, path) === undefined ||
        m.version === x.version ||
        m.t >= x.t
      )
        continue;
      const held =
        m.boot === x.boot ||
        (m.boot < x.boot && !((this.settledAt(m) ?? Infinity) < start));
      if (held && (live === undefined || m.t > live.t)) live = m;
    }
    if (live === undefined || this.seededBetween(live.t, x.t)) return false;
    const s = this.settledAt(live);
    const removed =
      s !== undefined &&
      this.loadTs.some((lt) => lt > s && lt > start && lt < x.t);
    return !removed && this.relayRefused.has(live.version);
  }

  private excuseByHistory(x: Mint, path: Path, version: number): boolean {
    const start = this.boots[x.boot]!.start;
    for (const [r, ps] of this.relayRefused) {
      if (!ps.includes(path) || r === version) continue;
      const m = this.mints.get(r);
      if (m === undefined || m.t >= x.t || this.seededBetween(m.t, x.t))
        continue;
      const inBoot =
        m.boot === x.boot || (this.lastSentBoot.get(r) ?? -1) >= x.boot;
      if (!inBoot) continue;
      const gone = (this.refusalSeen.get(r) ?? []).some(
        (seen) =>
          seen > start &&
          seen < x.t &&
          this.loadTs.some((lt) => lt > seen && lt < x.t),
      );
      if (!gone) return true;
    }
    return false;
  }

  private checkE7(env: Env, path: Path): void {
    const x = this.mints.get(env.version);
    if (x === undefined) throw new Error('harness: a sent write has no mint');
    const byRegs = this.excuseByRegisters(x, path);
    const byHist = this.excuseByHistory(x, path, env.version);
    if (byRegs && byHist) this.e7.both++;
    else if (byHist) this.e7.historyOnly++;
    else if (byRegs) this.e7.registersOnly++;
    if (byRegs) return;
    const room = this.room;
    const bind = this.bindOf(x);
    if (
      bind !== null &&
      bind.gen !== room.gen &&
      bind.lineage === room.lineage &&
      bind.index >= room.replayBase
    ) {
      this.reached.add('plainRefusedOldGen');
      this.oldGen.push({
        version: env.version,
        lost: x.lost,
        tombstone: this.drops.some(
          (d) =>
            d.path === path &&
            d.lineage === room.lineage &&
            d.index > bind.index &&
            d.index <= room.index,
        ),
      });
      return;
    }
    this.fail(
      'E7',
      `plain v${env.version} at ${path || 'root'} epoch ${env.ops.find((o) => o.path === path)?.epoch} refused 'epoch-bump', baseline ${room.baseline.get(path) ?? 0}`,
      room.lowered.get(path) ?? 'none',
    );
  }

  private probe(): void {
    const dl = this.log.slice(0, this.durable);
    const highs = storedHighs(dl);
    const { e, frontier } = this.probeEngine();
    const x = e.stamp('', false, 'set', frontier, -1);
    e.destroy();
    if (x.version <= highs.version)
      this.fail(
        'E3.probe',
        `a resumed engine mints v${x.version}, durable records hold v${highs.version}`,
      );
    if (!above(x.hlc, highs.stamp))
      this.fail(
        'E4.probe',
        `a resumed engine stamps ${hk(x.hlc)}, durable records hold ${hk(highs.stamp)}`,
      );
  }
}

// model lines 683-687
function lastOfGroup(log: readonly Stored[], i: number): number {
  let j = i;
  while (j + 1 < log.length && log[j + 1]!.group === log[i]!.group) j++;
  return j;
}

// ---------------------------------------------------------------- model lines 2338-2403: E2, the same history lived and resumed

const e2 = (make: () => World): Violation[] => {
  const out: Violation[] = [];
  const citeNames = (w: World, ds: readonly Dot[]): string =>
    ds
      .map((d) => w.dotName(d))
      .sort()
      .join(' ');
  const compare = (what: string, wa: World, a: Env, wb: World, b: Env) => {
    if (a.version !== b.version)
      out.push({
        check: 'E2.version',
        msg: `${what}: lived v${a.version}, resumed v${b.version}`,
      });
    const shape = (w: World, e: Env): string =>
      e.ops
        .map(
          (o) =>
            `${o.path || 'root'} ${o.kind} epoch ${o.epoch} citing [${citeNames(w, o.cites)}]`,
        )
        .join('; ');
    const x = shape(wa, a);
    const y = shape(wb, b);
    if (x !== y)
      out.push({
        check: 'E2.epoch',
        msg: `${what}: lived ${x}, resumed ${y}`,
      });
  };
  const worlds: World[] = [];
  const made = (): World => {
    const w = make();
    worlds.push(w);
    return w;
  };
  const lived = made();
  const resumed = made();
  lived.flushAll();
  resumed.flushAll();
  resumed.crash();
  for (const p of PATHS)
    for (const bump of [false, true])
      compare(
        `held ${p || 'root'}${bump ? ' bumped' : ''}`,
        lived,
        lived.write(p, bump, 0),
        resumed,
        resumed.write(p, bump),
      );
  for (const kind of ['boot', 'fork', 'plain', 'bump'] as const) {
    const a = made();
    const b = made();
    a.flushAll();
    b.flushAll();
    a.refresh();
    const fa = a.fork();
    b.crash();
    b.connect();
    b.recv();
    const fb = b.fork();
    // the view a boot opens with holds nothing, in the run that lived as in the one that crashed
    const viewIn = (fork: number): number | 'live' =>
      kind === 'boot' ? 0 : kind === 'fork' ? fork : 'live';
    for (const p of PATHS)
      compare(
        `${kind} ${p || 'root'}`,
        a,
        a.write(p, kind === 'bump', viewIn(fa)),
        b,
        b.write(p, kind === 'bump', viewIn(fb)),
      );
  }
  for (const w of worlds)
    out.push(...w.violations.filter((v) => v.check.startsWith('H.')));
  return out;
};

// ---------------------------------------------------------------- model lines 2405-2860: random histories

const rngOf = (seed: number) => {
  let s = seed | 0;
  return (): number => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

// Seed and step counts as the model's.
const STEPS = 180;
const SEEDS = 2000;
const EARLY = 0.25;
const PEER_DELETE = 0.3;
const TWO_OPS = 0.2;
const LONG = 600_000;

type Gen = (seed: number, stop?: number) => World;

const pickBy = (r: () => number, acts: readonly [number, () => unknown][]) => {
  let x = r() * acts.reduce((s, [wt]) => s + wt, 0);
  for (const [wt, act] of acts) {
    x -= wt;
    if (x < 0) {
      act();
      return;
    }
  }
};

type Profile = {
  readonly write: number;
  readonly del: number;
  readonly stale: number;
  readonly focus: number;
  readonly snap: number;
  readonly flush: number;
  readonly settle: number;
  readonly peer: number;
  readonly drop: number;
  readonly connect: number;
  readonly crash: number;
  readonly cut: number;
  readonly replay: number;
  readonly evict: number;
};

const PROFILES: readonly Profile[] = [
  {
    write: 9,
    del: 0.3,
    stale: 0.35,
    focus: 0,
    snap: 3,
    flush: 8,
    settle: 3,
    peer: 3,
    drop: 1.5,
    connect: 3,
    crash: 1.5,
    cut: 1,
    replay: 0.5,
    evict: 0.35,
  },
  {
    write: 4,
    del: 0.2,
    stale: 0.85,
    focus: 0.8,
    snap: 3,
    flush: 8,
    settle: 5,
    peer: 0.2,
    drop: 8,
    connect: 8,
    crash: 1.5,
    cut: 2,
    replay: 0.95,
    evict: 0.1,
  },
  {
    write: 4,
    del: 0.2,
    stale: 0.85,
    focus: 0.8,
    snap: 3,
    flush: 8,
    settle: 5,
    peer: 0.2,
    drop: 2,
    connect: 3,
    crash: 5,
    cut: 2,
    replay: 0.95,
    evict: 0.1,
  },
  {
    write: 6,
    del: 0.2,
    stale: 0.85,
    focus: 0.9,
    snap: 8,
    flush: 8,
    settle: 5,
    peer: 0.2,
    drop: 12,
    connect: 12,
    crash: 1.5,
    cut: 2,
    replay: 0.95,
    evict: 0.05,
  },
  {
    write: 6,
    del: 0.2,
    stale: 0.85,
    focus: 0.9,
    snap: 8,
    flush: 8,
    settle: 5,
    peer: 0.2,
    drop: 10,
    connect: 10,
    crash: 3,
    cut: 2,
    replay: 0.95,
    evict: 0.05,
  },
  {
    write: 6,
    del: 0.6,
    stale: 0.5,
    focus: 0.8,
    snap: 3,
    flush: 8,
    settle: 5,
    peer: 0.2,
    drop: 3,
    connect: 6,
    crash: 1.5,
    cut: 3,
    replay: 0.95,
    evict: 0.05,
  },
  {
    write: 6,
    del: 0.4,
    stale: 0.7,
    focus: 0.8,
    snap: 3,
    flush: 3,
    settle: 3,
    peer: 0.3,
    drop: 2,
    connect: 3,
    crash: 5,
    cut: 3,
    replay: 0.9,
    evict: 0.05,
  },
];

const runRandom: Gen = (seed, stop = STEPS) => {
  const r = rngOf(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  const r2 = rngOf(seed * 104723 + 29);
  const second = (p: Path): Path | undefined => {
    if (r2() >= TWO_OPS) return undefined;
    const others = PATHS.filter((x) => x !== p);
    return others[Math.floor(r2() * others.length)];
  };
  const canBump = PATHS.filter(() => r() < 0.4);
  const schema = r() < 0.5 ? 1 + Math.floor(r() * 3) : undefined;
  const pr = pick(PROFILES);
  const focus = pick<Path>(['a', 'b']);
  const at = (): Path => (r() < pr.focus ? focus : pick(PATHS));
  const w = new World({
    canBump,
    ...(schema === undefined ? {} : { schema }),
  });
  w.peer('a', true);
  w.peer('b', true);
  w.peer('', r() < 0.5);
  if (r() < EARLY) {
    for (let n = 1 + Math.floor(r() * 3); n > 0; n--) {
      w.wall += 1;
      w.write(pick(PATHS), r() < 0.3, 'live', r() < 0.4 ? 'delete' : 'set');
      if (r() < 0.5) w.flush();
      if (r() < 0.2) w.crash();
    }
  }
  w.connect();
  w.recv();
  w.flush();
  for (let i = 0; i < stop; i++) {
    w.wall += 1 + Math.floor(r() * 3);
    pickBy(r, [
      [
        pr.write,
        () => {
          const p = at();
          w.write(
            p,
            r() < 0.3,
            r() < pr.stale ? Math.floor(r() * 4) : 'live',
            r() < pr.del ? 'delete' : 'set',
            second(p),
          );
        },
      ],
      [2, () => w.fork()],
      [pr.flush, () => w.flush()],
      [8, () => w.send()],
      [8, () => w.relay()],
      [8, () => w.recv()],
      [pr.settle, () => w.settle()],
      [
        pr.peer,
        () =>
          w.peer(
            pick(PATHS),
            r() < 0.4,
            r() < 0.15 ? 1000 : 0,
            r() < PEER_DELETE ? 'delete' : 'set',
          ),
      ],
      [pr.snap, () => w.snap()],
      [pr.drop, () => w.disconnect()],
      [pr.connect, () => w.connect()],
      [pr.crash, () => w.crash(r() < 0.5 ? Math.floor(r() * (w.wall + 1)) : 0)],
      [pr.cut, () => w.cut(r() < pr.replay ? 'replay' : 'discard')],
      [pr.evict, () => w.evict()],
    ]);
  }
  if (stop === STEPS) {
    w.connect();
    w.settle();
  }
  return w;
};

const HUNT_STEPS = 70;
const HUNT_SEEDS = 1500;

// Seam: the guard has a third form of this suite's own, 'welcome' (the wider guard, in the header).
type Guard = 'none' | 'room' | 'welcome';
const runHunt =
  (losesInstall: boolean, guard: Guard): Gen =>
  (seed, stop = HUNT_STEPS) => {
    const r = rngOf(seed * 7919 + 13);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
    const w = new World({ canBump: [] });
    const crash = (back = 0): void => {
      if (guard === 'room' && w.installLagsRoom()) w.flushAll();
      if (guard === 'welcome' && w.installLagsWelcome()) w.flushAll();
      w.crash(back);
    };
    w.peer('a', true);
    w.peer('b', true);
    w.peer('', r() < 0.5);
    w.connect();
    w.recv();
    w.flush();
    for (let i = 0; i < stop; i++) {
      w.wall += 1 + Math.floor(r() * 3);
      pickBy(r, [
        [
          9,
          () =>
            w.write(
              pick(PATHS),
              r() < 0.15,
              r() < 0.35 ? Math.floor(r() * 4) : 'live',
              r() < 0.5 ? 'delete' : 'set',
            ),
        ],
        [2, () => w.fork()],
        [6, () => w.flush()],
        [6, () => w.send()],
        [6, () => w.relay()],
        [6, () => w.recv()],
        [3, () => w.settle()],
        [
          3,
          () =>
            w.peer(
              pick(PATHS),
              r() < 0.5,
              r() < 0.15 ? 1000 : 0,
              r() < PEER_DELETE ? 'delete' : 'set',
            ),
        ],
        [3, () => w.snap()],
        [1.5, () => w.disconnect()],
        [3, () => w.connect()],
        [2, () => crash(r() < 0.5 ? Math.floor(r() * (w.wall + 1)) : 0)],
        [
          2,
          () => {
            crash();
            w.write(pick(PATHS), false, 'live', r() < 0.5 ? 'delete' : 'set');
          },
        ],
        [
          losesInstall ? 0 : 2,
          () => {
            if (!w.cut(r() < 0.8 ? 'replay' : 'discard')) return;
            w.connect();
            w.recv();
            w.flushAll();
            crash();
            w.write(pick(PATHS), false);
          },
        ],
        [
          losesInstall ? 2 : 0,
          () => {
            if (!w.cut(r() < 0.8 ? 'replay' : 'discard')) return;
            w.connect();
            w.recv();
            crash();
            w.write(pick(PATHS), false);
          },
        ],
        [
          1,
          () => {
            const f = w.fork();
            if (!w.cut(r() < 0.75 ? 'replay' : 'discard')) return;
            w.connect();
            w.recv();
            w.flush();
            w.write(pick(PATHS), false, f);
          },
        ],
        [1.5, () => w.cut(r() < 0.7 ? 'replay' : 'discard')],
        [0.4, () => w.evict()],
      ]);
    }
    if (stop === HUNT_STEPS) {
      w.connect();
      w.settle();
    }
    return w;
  };

const RECEIPT_STEPS = 40;
const RECEIPT_SEEDS = 300;

const runReceipts: Gen = (seed, stop = RECEIPT_STEPS) => {
  const r = rngOf(seed * 104729 + 7);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  const p = pick<Path>(['a', 'b']);
  const q: Path = p === 'a' ? 'b' : 'a';
  const w = new World({ canBump: r() < 0.5 ? [q] : [] });
  let n = 0;
  const go = (f: () => unknown): void => {
    if (n++ >= stop) return;
    w.wall += 1 + Math.floor(r() * 3);
    f();
  };
  const noise = (most: number, peerOnly = false): void => {
    for (let i = Math.floor(r() * (most + 1)); i > 0; i--) {
      const x = r();
      const at = pick<Path>([q, '']);
      if (peerOnly || x < 0.45)
        go(() =>
          w.peer(
            at,
            r() < 0.4,
            r() < 0.1 ? 1000 : 0,
            r() < PEER_DELETE ? 'delete' : 'set',
          ),
        );
      else if (x < 0.85)
        go(() => w.write(at, r() < 0.3, 'live', r() < 0.3 ? 'delete' : 'set'));
      else go(() => w.flush());
    }
  };
  const sendAll = (): void => {
    w.flushAll();
    while (w.send());
    while (w.relay());
  };
  const loseEcho = (): void => {
    const how = pick(['drop', 'crash', 'none'] as const);
    if (how === 'drop') go(() => w.disconnect());
    if (how === 'crash') go(() => w.crash(r() < 0.3 ? 5 : 0));
  };
  w.peer(p, true);
  w.peer(q, r() < 0.5);
  w.peer('', r() < 0.5);
  go(() => w.connect());
  go(() => w.recv());
  go(() => w.flush());
  if (r() < 0.5) {
    noise(3);
    go(() => w.settle());
    go(() => w.write(p, false, 'live', 'delete'));
    go(sendAll);
    loseEcho();
    noise(2, true);
    go(() => w.cut('replay'));
    go(() => w.connect());
    go(() => w.recv());
    const crash = pick(['none', 'durable', 'durable', 'lost'] as const);
    if (crash === 'durable') go(() => w.flushAll());
    if (crash !== 'none') go(() => w.crash());
    if (crash === 'lost' && r() < 0.5) {
      go(() => w.connect());
      go(() => w.recv());
      go(() => w.flushAll());
    }
    noise(1, true);
    go(() => w.write(p, false));
  } else {
    if (r() < 0.4) {
      noise(2);
      go(() => w.settle());
      go(() => w.cut('replay'));
      go(() => w.connect());
      go(() => w.recv());
      go(() => w.flush());
    }
    noise(2);
    go(() => w.settle());
    go(() => w.write(p, false));
    go(sendAll);
    if (r() < 0.6) go(() => w.disconnect());
    else go(() => w.crash(r() < 0.3 ? 5 : 0));
    noise(1, true);
    go(() => w.connect());
    go(() => w.recv());
    if (r() < 0.8) go(() => w.flushAll());
    noise(1);
    go(() => w.crash(r() < 0.3 ? 5 : 0));
    noise(1, true);
    go(() => w.write(p, false));
  }
  go(() => w.connect());
  go(() => w.settle());
  noise(3);
  if (stop === RECEIPT_STEPS) {
    w.connect();
    w.settle();
  }
  return w;
};

// ---------------------------------------------------------------- model lines 2862-2956: the sweep

type SweepResult = {
  readonly checks: ReadonlySet<Check>;
  readonly examples: readonly string[];
  readonly reached: ReadonlyMap<Shape, number>;
  readonly kills: ReadonlyMap<Check, number>;
  readonly oldGen: readonly OldGen[];
  readonly emptyRoomWrites: number;
  readonly seedsSent: number;
  readonly e5: { readonly chances: number; readonly judged: number };
  readonly e7: World['e7'];
};
type SweepOpts = {
  readonly seeds?: number;
  readonly gen?: Gen;
  readonly steps?: number;
  readonly e2?: boolean;
};

const sweep = (o: SweepOpts = {}): SweepResult => {
  const gen = o.gen ?? runRandom;
  const steps = o.steps ?? STEPS;
  const checks = new Set<Check>();
  const kills = new Map<Check, number>();
  const examples: string[] = [];
  const reached = new Map<Shape, number>();
  const oldGen: OldGen[] = [];
  let emptyRoomWrites = 0;
  let seedsSent = 0;
  let chances = 0;
  let judged = 0;
  const e7 = { both: 0, historyOnly: 0, registersOnly: 0 };
  for (let s = 1; s <= (o.seeds ?? SEEDS); s++) {
    const w = gen(s);
    const vs = [...w.violations];
    if (o.e2 !== false) {
      vs.push(...e2(() => gen(s)));
      vs.push(...e2(() => gen(s, 1 + ((s * 37) % (steps - 1)))));
    }
    for (const c of new Set(vs.map((v) => v.check)))
      kills.set(c, (kills.get(c) ?? 0) + 1);
    for (const v of vs) {
      checks.add(v.check);
      if (examples.length < 6) examples.push(`seed ${s}: ${v.check} ${v.msg}`);
    }
    for (const x of w.reached) reached.set(x, (reached.get(x) ?? 0) + 1);
    oldGen.push(...w.oldGen);
    emptyRoomWrites += w.emptyRoomWrites;
    seedsSent += w.sends.filter((e) => e.seed === true).length;
    chances += w.e5Chances;
    judged += w.e5Judged;
    e7.both += w.e7.both;
    e7.historyOnly += w.e7.historyOnly;
    e7.registersOnly += w.e7.registersOnly;
  }
  return {
    checks,
    examples,
    reached,
    kills,
    oldGen,
    emptyRoomWrites,
    seedsSent,
    e5: { chances, judged },
    e7,
  };
};

const memo = <T>(f: () => T): (() => T) => {
  let v: { x: T } | null = null;
  return () => (v ??= { x: f() }).x;
};
const clean = memo(() => sweep());
const hunts = [false, true].map((lose) =>
  memo(() =>
    sweep({
      gen: runHunt(lose, 'none'),
      seeds: HUNT_SEEDS,
      steps: HUNT_STEPS,
    }),
  ),
);
const receipts = memo(() =>
  sweep({ gen: runReceipts, seeds: RECEIPT_SEEDS, steps: RECEIPT_STEPS }),
);

const lawsOf = (w: World): Law[] =>
  [...new Set(w.violations.map((v) => lawOf(v.check)))].sort();
const e2Of = (make: () => World): Check[] =>
  [...new Set(e2(make).map((v) => v.check))].sort();
const epochs = (e: Env): [Path, string, number][] =>
  e.ops.map((o) => [o.path, o.kind, o.epoch]);

// ---------------------------------------------------------------- model lines 2958-3293: pinned schedules

const s1 = () => {
  const w = new World({ canBump: [] });
  w.connect();
  w.settle();
  w.write('a', false);
  w.settle();
  w.crash();
  const held = w.write('a', false);
  w.connect();
  w.settle();
  return { w, held };
};

const s3 = () => {
  const w = new World({ canBump: [] });
  w.peer('a', false, 5000);
  w.connect();
  w.settle();
  const own = w.write('a', false);
  w.settle();
  w.crash(10000);
  return { w, own };
};

const carriedThenReboot = () => {
  const w = new World({ canBump: [] });
  w.peer('a', true);
  w.connect();
  w.settle();
  const carried = w.write('a', false);
  w.settle();
  return { w, carried };
};

const s4 = () => {
  const { w, carried } = carriedThenReboot();
  w.crash();
  const held = w.write('a', false);
  w.connect();
  w.settle();
  return { w, carried, held };
};

const s5 = () => {
  const w = new World({ canBump: [] });
  w.peer('a', true);
  w.connect();
  w.settle();
  const fork = w.fork();
  const carried = w.write('a', false);
  w.settle();
  w.snap();
  w.settle();
  const stale = w.write('a', false, fork);
  w.settle();
  return { w, carried, stale };
};

const s6 = () => {
  const w = new World({ canBump: [] });
  w.connect();
  w.settle();
  const bumped = w.write('a', true);
  w.settle();
  const early = w.write('a', false);
  w.settle();
  w.snap();
  w.settle();
  const late = w.write('a', false);
  w.settle();
  return { w, bumped, early, late };
};

const s7 = () => {
  const w = new World({ canBump: [], schema: 3 });
  w.peer('', false);
  w.peer('b', true);
  w.connect();
  w.settle();
  w.write('a', false);
  w.settle();
  w.evict();
  w.connect();
  w.settle();
  return { w };
};

const s8 = () => {
  const w = new World({ canBump: [''] });
  w.connect();
  w.settle();
  w.write('', true);
  w.settle();
  w.evict();
  w.connect();
  w.settle();
  return { w };
};

const s18 = () => {
  const w = new World({ canBump: [] });
  w.connect();
  w.settle();
  w.write('a', false);
  w.settle();
  const lost = w.write('b', false);
  w.send();
  w.relay();
  w.recv();
  w.crash();
  const again = w.write('b', false);
  w.connect();
  w.settle();
  return { w, lost, again };
};

const sameGenReboot = () => {
  const { w, carried } = carriedThenReboot();
  w.crash();
  w.connect();
  w.settle();
  const stale = w.write('a', false, 0);
  w.settle();
  return { w, carried, stale };
};

const afterCut = (policy: Policy) => {
  const { w } = carriedThenReboot();
  w.cut(policy);
  w.connect();
  w.settle();
  return { w };
};

const crossCutFork = (view: 'fork' | 'boot' = 'fork') => {
  const { w, carried } = carriedThenReboot();
  w.cut('replay');
  const fork = view === 'boot' ? 0 : w.fork();
  w.connect();
  w.settle();
  const stale = w.write('a', false, fork);
  w.settle();
  return { w, carried, stale };
};

const cutInstalled = () => {
  const { w, carried } = carriedThenReboot();
  w.cut('replay');
  w.connect();
  w.settle();
  return { w, carried };
};

const cutInstallCrashHeld = () => {
  const { w, carried } = cutInstalled();
  w.crash();
  const held = w.write('a', false);
  w.connect();
  w.settle();
  return { w, carried, held };
};

const droppedTombstone = () => {
  const w = new World({ canBump: [] });
  w.peer('a', true);
  w.connect();
  w.settle();
  const del = w.write('a', false, 'live', 'delete');
  w.settle();
  w.cut('replay');
  w.connect();
  w.settle();
  const recreate = w.write('a', false);
  w.settle();
  return { w, del, recreate };
};

const evidenceThenDrop = () => {
  const { w } = cutInstalled();
  const del = w.write('a', false, 'live', 'delete');
  w.settle();
  w.cut('replay');
  w.connect();
  w.settle();
  const recreate = w.write('a', false);
  w.settle();
  return { w, del, recreate };
};

const replayedTail = () => {
  const w = new World({ canBump: [] });
  w.peer('a', true);
  w.connect();
  w.settle();
  const carried = w.write('a', false);
  w.flush();
  w.cut('replay');
  const fork = w.fork();
  w.connect();
  w.settle();
  const stale = w.write('a', false, fork);
  w.settle();
  return { w, carried, stale };
};

const ownLostInGen = () => {
  const { w } = cutInstalled();
  w.peer('a', false);
  return w;
};

const evidenceLife = () => {
  const w = ownLostInGen();
  const installed = w.probeEpoch('a');
  w.disconnect();
  w.connect();
  w.settle();
  const sameGen = w.probeEpoch('a');
  w.cut('replay');
  w.connect();
  w.settle();
  const nextGen = w.probeEpoch('a');
  return { w, installed, sameGen, nextGen };
};

const upToDate = () => {
  const { w, carried } = cutInstalled();
  w.disconnect();
  w.connect();
  w.settle();
  w.crash();
  const held = w.write('a', false);
  w.connect();
  w.settle();
  return { w, carried, held };
};

const seedPending = () => {
  const w = new World({ canBump: [] });
  w.peer('a', true);
  w.connect();
  w.settle();
  w.disconnect();
  const carried = w.write('a', false);
  w.flush();
  w.evict();
  w.connect();
  w.recv();
  w.flush();
  return { w, carried };
};

const carriedAcrossReboot = (reboot: boolean) => {
  const { w, carried } = seedPending();
  if (reboot) {
    w.crash();
    w.connect();
    w.recv();
    w.flush();
  }
  const next = w.write('a', false);
  w.settle();
  return { w, carried, next };
};

const mintedBeforeDrop = () => {
  const w = new World({ canBump: [] });
  w.peer('a', true);
  w.connect();
  w.settle();
  const del = w.write('a', false, 'live', 'delete');
  w.settle();
  w.disconnect();
  const recreate = w.write('a', false);
  w.flush();
  w.cut('replay');
  w.connect();
  w.settle();
  return { w, del, recreate };
};

const lostInstall = (flushInstall: boolean) => {
  const w = new World({ canBump: [] });
  w.peer('a', true);
  w.connect();
  w.settle();
  const del = w.write('a', false, 'live', 'delete');
  w.settle();
  w.cut('replay');
  w.connect();
  w.recv();
  if (flushInstall) w.flush();
  w.crash();
  const genAtMint = w.roomGen();
  const held = w.write('a', false);
  w.connect();
  w.settle();
  return { w, del, held, genAtMint };
};

const lostInstallAcrossDiscard = () => {
  const w = new World({ canBump: [] });
  w.peer('', true);
  w.connect();
  w.settle();
  const root = w.write('', false);
  w.settle();
  w.cut('discard');
  w.cut('replay');
  w.connect();
  w.recv();
  w.crash();
  const held = w.write('', false);
  w.connect();
  w.settle();
  return { w, root, held };
};

const skippedDiscard = () => {
  const w = new World({ canBump: [] });
  w.peer('', true);
  w.connect();
  w.settle();
  const first = w.write('', false);
  w.settle();
  w.disconnect();
  const again = w.write('', false);
  w.flush();
  w.cut('discard');
  w.cut('replay');
  w.connect();
  w.settle();
  return { w, first, again };
};

// ---------------------------------------------------------------- tests

describe('IMPL resume on opSync: smoke', () => {
  it('a write is recorded, made durable, sent, admitted and acked', () => {
    const w = new World({ canBump: [] });
    w.connect();
    w.settle();
    const env = w.write('a', false);
    w.settle();
    expect(w.acks.has(env.version)).toBe(true);
    expect(w.sentAt(env.version)).toEqual(env);
    expect(w.violations).toEqual([]);
  });
});

describe('IMPL resume on opSync: the laws over random histories with crashes (model lines 3310-3372)', () => {
  it(
    `E1 to E7 hold over ${SEEDS} random histories: at every durable prefix, at the relay, and E2 at the end and at one crash point inside`,
    () => {
      const r = clean();
      expect(r.examples).toEqual([]);
      expect(r.emptyRoomWrites).toBe(0);
    },
    LONG,
  );

  it('the generator reaches every shape the laws need, generated clears included', () => {
    const r = clean();
    const all: Shape[] = [
      'carriedEpoch',
      'heldEdit',
      'heldBelowOwnExposed',
      'staleFork',
      'bumpRefused',
      'refusalBeforeSnapshot',
      'refusalAfterSnapshot',
      'crashUndurable',
      'versionReminted',
      'emptyTailReboot',
      'wallBack',
      'sameGenWelcome',
      'newGenReplay',
      'newGenDiscard',
      'seedAfterDeadLineage',
      'seedAcked',
      'replayedAdmittedInNewGen',
      'ownSiblingKeptByCut',
      'evidenceCarries',
      'heldOverEvidence',
      'ownTombstoneDropped',
      'recreateAfterDrop',
      'sameGenOwnLost',
      'upToDateWelcome',
      'seedPendingReboot',
      'plainRefusedOldGen',
      'lostInstallHeld',
      'ineligibleDiscarded',
      'peerDelete',
      'twoDeletesAtCut',
      'writeBeforeAdoption',
      'twoOpEnvelope',
      'twoOpRefused',
      'generatedClear',
      'clearAdmitted',
    ];
    expect(all.filter((s) => !r.reached.has(s))).toEqual([]);
  });

  it("E7's second exception is only the binding case: each excused refusal continued into a newer generation past a replay cut that dropped a tombstone at the path", () => {
    const r = clean();
    expect(r.oldGen.length).toBeGreaterThan(0);
    expect(r.oldGen.filter((x) => !x.tombstone)).toEqual([]);
  });

  it('E5 judges the writes its wording covers, live, bumped and forked', () => {
    const r = clean();
    expect(r.e5.judged).toBeGreaterThan(0);
    expect(r.e5.judged).toBeLessThanOrEqual(r.e5.chances);
  });
});

describe('IMPL resume on opSync: pinned schedules (model lines 3463-3580)', () => {
  it('S-1: acked v1, empty tail, reboot: the next write is v2', () => {
    const ok = s1();
    expect(ok.held.version).toBe(2);
    expect(ok.w.acks.has(ok.held.version)).toBe(true);
    expect(ok.w.violations).toEqual([]);
  });

  it('S-3: an own stamp far ahead of the wall, acked, reboot with the wall back: the next stamp is above it and admitted', () => {
    const ok = s3();
    expect(ok.own.stamp.p).toBeGreaterThan(5000);
    const next = ok.w.write('b', false);
    expect(above(next.stamp, ok.own.stamp)).toBe(true);
    ok.w.connect();
    ok.w.settle();
    expect(ok.w.acks.has(next.version)).toBe(true);
    expect(ok.w.violations).toEqual([]);
  });

  it("S-4 and the review's third schedule: a carried epoch, acked, reboot, a held edit before the welcome: stamped at the carried epoch", () => {
    const ok = s4();
    expect(ok.carried.ops[0]!.epoch).toBe(1);
    expect(ok.carried.bump).toBe(false);
    expect(ok.w.sentAt(ok.held.version)?.ops[0]!.epoch).toBe(1);
    expect(ok.w.acks.has(ok.held.version)).toBe(true);
    expect(ok.w.violations).toEqual([]);
  });

  it('S-5: a fork opened before a snapshot commits at a path of an own carried epoch: it keeps the epoch', () => {
    const ok = s5();
    expect(ok.stale.ops[0]!.cites).toEqual([]);
    expect(ok.stale.ops[0]!.epoch).toBe(1);
    expect(ok.w.violations).toEqual([]);
  });

  it('S-6: a refused bump, a plain write before the snapshot (still up, refused), the snapshot, a plain write (admitted at 0)', () => {
    const ok = s6();
    expect(ok.w.refusedVersions.has(ok.bumped.version)).toBe(true);
    expect(ok.early.ops[0]!.epoch).toBe(1);
    expect(ok.w.refusedVersions.has(ok.early.version)).toBe(true);
    expect(ok.late.ops[0]!.epoch).toBe(0);
    expect(ok.w.acks.has(ok.late.version)).toBe(true);
    expect(ok.w.violations).toEqual([]);
  });

  it('S-7: a seed over live registers is one root set of the store as it stands, no cites, no clears, epoch 0, valid', () => {
    const ok = s7();
    const seed = ok.w.sends.find((e) => e.seed === true);
    expect(seed?.real.ops).toEqual([
      { kind: 'set', path: [], next: expect.anything(), cites: [], epoch: 0 },
    ]);
    expect(validateEnvelope(seed!.real)).toBeNull();
    expect(seed?.schema).toBe(3);
    expect(ok.w.violations).toEqual([]);
  });

  it('S-8: a root floor above 0 before an eviction: the seed is at epoch 0', () => {
    const ok = s8();
    expect(ok.w.sends.find((e) => e.seed === true)?.ops[0]!.epoch).toBe(0);
    expect(ok.w.violations).toEqual([]);
  });

  it('S18: a version minted and lost in a crash is minted again with other content and admitted', () => {
    const ok = s18();
    expect(ok.again.version).toBe(ok.lost.version);
    expect(ok.again.content).not.toBe(ok.lost.content);
    expect(ok.w.sentAt(ok.again.version)?.content).toBe(ok.again.content);
    expect(ok.w.acks.has(ok.again.version)).toBe(true);
    expect(ok.w.violations).toEqual([]);
  });

  it('a reboot into the same generation keeps the floors: a stale write keeps the own epoch', () => {
    const ok = sameGenReboot();
    expect(ok.stale.ops[0]!.epoch).toBe(1);
    expect(ok.w.violations).toEqual([]);
  });

  it('a replay cut that keeps the own sibling carries its epoch as evidence; a discard cut carries nothing over', () => {
    const replay = afterCut('replay');
    expect(replay.w.probeEpoch('a')).toBe(1);
    expect(replay.w.violations).toEqual([]);
    const discard = afterCut('discard');
    expect(discard.w.probeEpoch('a')).toBe(0);
    expect(discard.w.violations).toEqual([]);
  });
});

describe('IMPL resume on opSync: the rewritten floors rule (model lines 3582-3706)', () => {
  it("a replay cut, a fork opened before the new welcome commits at the kept sibling's path: it cites the sibling it had seen, at its epoch", () => {
    const ok = crossCutFork();
    expect(ok.stale.ops[0]!.cites).toEqual([
      { origin: OWN, hlc: ok.carried.stamp },
    ]);
    expect(ok.stale.ops[0]!.epoch).toBe(1);
    expect(ok.w.acks.has(ok.stale.version)).toBe(true);
    expect(ok.w.violations).toEqual([]);
  });

  it("a replay cut, a write in the view its boot opened with, at the kept sibling's path: stamped at the sibling's epoch", () => {
    const ok = crossCutFork('boot');
    expect(ok.carried.ops[0]!.epoch).toBe(1);
    expect(ok.stale.ops[0]!.cites).toEqual([]);
    expect(ok.stale.ops[0]!.epoch).toBe(1);
    expect(ok.w.acks.has(ok.stale.version)).toBe(true);
    expect(ok.w.violations).toEqual([]);
  });

  it("the review's first schedule: carried epoch acked, a replay cut, install, a crash, a held edit before the first welcome: stamped at the sibling's epoch by the durable evidence; E2 holds", () => {
    const ok = cutInstallCrashHeld();
    expect(ok.held.ops[0]!.cites).toEqual([]);
    expect(ok.held.ops[0]!.epoch).toBe(1);
    expect(ok.w.acks.has(ok.held.version)).toBe(true);
    expect(ok.w.violations).toEqual([]);
    expect(e2Of(() => cutInstalled().w)).toEqual([]);
  });

  it("the review's second schedule: a delete carrying epoch 1, a replay cut drops the tombstone and its baseline, a plain recreate: stamped 0 and admitted", () => {
    const ok = droppedTombstone();
    expect(ok.del.ops[0]!.kind).toBe('delete');
    expect(ok.del.ops[0]!.epoch).toBe(1);
    expect(ok.w.acks.has(ok.del.version)).toBe(true);
    expect(ok.recreate.ops[0]!.cites).toEqual([]);
    expect(ok.recreate.ops[0]!.epoch).toBe(0);
    expect(ok.w.acks.has(ok.recreate.version)).toBe(true);
    expect(ok.w.violations).toEqual([]);
  });

  it('evidence from a kept own sibling, an own delete there in that generation, a replay cut that drops the tombstone: the recreate is stamped 0 and admitted', () => {
    const ok = evidenceThenDrop();
    expect(ok.del.ops[0]!.epoch).toBe(1);
    expect(ok.recreate.ops[0]!.epoch).toBe(0);
    expect(ok.w.acks.has(ok.recreate.version)).toBe(true);
    expect(ok.w.violations).toEqual([]);
  });

  it('a pending write of the older generation replayed into the new one counts after that adopted: a stale fork keeps its epoch', () => {
    const ok = replayedTail();
    expect(ok.w.acks.has(ok.carried.version)).toBe(true);
    expect(ok.stale.ops[0]!.epoch).toBe(1);
    expect(ok.w.violations).toEqual([]);
  });

  it('the evidence is set by the install that adopts a generation and does not change inside it; E2 holds', () => {
    const ok = evidenceLife();
    expect([ok.installed, ok.sameGen, ok.nextGen]).toEqual([1, 1, 0]);
    expect(ok.w.violations).toEqual([]);
    expect(e2Of(() => ownLostInGen())).toEqual([]);
  });

  it('an up-to-date welcome carries no evidence and changes none: a held edit after a reboot keeps the own epoch', () => {
    const ok = upToDate();
    expect(ok.w.reached.has('upToDateWelcome')).toBe(true);
    expect(ok.held.ops[0]!.epoch).toBe(1);
    expect(ok.w.acks.has(ok.held.version)).toBe(true);
    expect(ok.w.violations).toEqual([]);
  });

  it('a pending seed restored after a reboot registers the seed and its dependents only, so the next plain write cites nothing and is admitted at 0 as without the reboot; E2 holds', () => {
    for (const reboot of [false, true]) {
      const ok = carriedAcrossReboot(reboot);
      expect(ok.carried.ops[0]!.epoch).toBe(1);
      expect(ok.next.ops[0]!.cites).toEqual([]);
      expect(ok.next.ops[0]!.epoch).toBe(0);
      expect(ok.w.acks.has(ok.next.version)).toBe(true);
      expect(ok.w.violations).toEqual([]);
    }
    expect(e2Of(() => seedPending().w)).toEqual([]);
  });
});

describe("IMPL resume on opSync: a write's generation is its binding, and eligibility (model lines 3708-3762)", () => {
  it('a plain write minted offline in the older generation, carrying the epoch of an own tombstone the replay cut drops, is replayed into the new generation and refused epoch-bump: excused as the binding case', () => {
    const r = mintedBeforeDrop();
    expect(r.del.ops[0]!.epoch).toBe(1);
    expect(r.recreate.ops[0]!.cites).toEqual([
      { origin: OWN, hlc: r.del.stamp },
    ]);
    expect(r.recreate.ops[0]!.epoch).toBe(1);
    expect(r.w.refusedVersions.has(r.recreate.version)).toBe(true);
    expect(r.w.oldGen).toEqual([
      { version: r.recreate.version, tombstone: true, lost: false },
    ]);
    expect(r.w.violations).toEqual([]);
  });

  it("the hunt's schedule: a crash loses the first install of the new generation; a held edit after the reboot is stamped 1 by its acked delete and refused in the new one: excused; with the install durable it is stamped 0 and admitted", () => {
    const r = lostInstall(false);
    expect(r.del.ops[0]!.epoch).toBe(1);
    expect(r.w.acks.has(r.del.version)).toBe(true);
    expect(r.genAtMint).toBe(r.w.roomGen());
    expect(r.held.ops[0]!.epoch).toBe(1);
    expect(r.w.refusedVersions.has(r.held.version)).toBe(true);
    expect(r.w.oldGen).toEqual([
      { version: r.held.version, tombstone: true, lost: true },
    ]);
    expect(r.w.violations).toEqual([]);
    const control = lostInstall(true);
    expect(control.held.ops[0]!.epoch).toBe(0);
    expect(control.w.acks.has(control.held.version)).toBe(true);
    expect(control.w.oldGen).toEqual([]);
    expect(control.w.violations).toEqual([]);
  });

  it("the hunt's variant: a discard cut, a replay cut, the install lost in a crash, a held root edit stamped 1: discarded at the install and never sent", () => {
    const r = lostInstallAcrossDiscard();
    expect(r.root.ops[0]!.epoch).toBe(1);
    expect(r.w.acks.has(r.root.version)).toBe(true);
    expect(r.held.ops[0]!.epoch).toBe(1);
    expect(r.w.discarded.has(r.held.version)).toBe(true);
    expect(r.w.sentAt(r.held.version)).toBeUndefined();
    expect(r.w.violations).toEqual([]);
  });

  it("the audit's schedule: a pending write across a discard cut the client never installed, then a replay cut: discarded, not refused", () => {
    const ok = skippedDiscard();
    expect(ok.first.ops[0]!.epoch).toBe(1);
    expect(ok.again.ops[0]!.epoch).toBe(1);
    expect(ok.w.discarded.has(ok.again.version)).toBe(true);
    expect(ok.w.sentAt(ok.again.version)).toBeUndefined();
    expect(ok.w.violations).toEqual([]);
  });
});

describe('IMPL resume on opSync: the hunts (model lines 3764-3798)', () => {
  for (const losesInstall of [false, true])
    it(
      `E1 to E7 hold over ${HUNT_SEEDS} seeds, E2 included, with crashes that ${losesInstall ? 'lose' : 'keep'} the install of a new generation; every seed sent has the seed's shape; every excused refusal is the binding case`,
      () => {
        const r = hunts[losesInstall ? 1 : 0]!();
        expect(r.examples).toEqual([]);
        expect(r.seedsSent).toBeGreaterThan(0);
        expect(r.oldGen.length).toBeGreaterThan(0);
        expect(r.oldGen.filter((x) => !x.tombstone)).toEqual([]);
        if (losesInstall)
          expect(r.oldGen.filter((x) => x.lost).length).toBeGreaterThan(0);
      },
      LONG,
    );

  // the model's guard covers the room's generation only, so its claim about lost installs is not made here
  it(
    'with only the install of the room generation made durable before a crash, every law holds (an install of a generation the room has left can still be lost: seed 817)',
    () => {
      for (const losesInstall of [false, true]) {
        const r = sweep({
          gen: runHunt(losesInstall, 'room'),
          seeds: HUNT_SEEDS,
          steps: HUNT_STEPS,
          e2: false,
        });
        expect(r.examples).toEqual([]);
      }
    },
    LONG,
  );

  it(
    'this suite: with every crash that would lose an install made durable first (the journal behind the last welcome), no excused refusal comes from a lost install',
    () => {
      for (const losesInstall of [false, true]) {
        const r = sweep({
          gen: runHunt(losesInstall, 'welcome'),
          seeds: HUNT_SEEDS,
          steps: HUNT_STEPS,
          e2: false,
        });
        expect(r.examples).toEqual([]);
        expect(r.oldGen.filter((x) => x.lost)).toEqual([]);
      }
    },
    LONG,
  );

  it('the wider guard, pinned: hunt seed 817, keep form, room guard: the install of gen 3 is lost to a crash after a cut moved the room to gen 4; the held edit v6 is refused in gen 5 and excused as the binding case; no law is red', () => {
    const w = runHunt(false, 'room')(817);
    expect(w.violations).toEqual([]);
    expect(w.oldGen).toEqual([{ version: 6, lost: true, tombstone: true }]);
  });
});

describe('IMPL resume on opSync: a crash changes the stamps and nothing else (model lines 3800-4047)', () => {
  const peerAhead = () => {
    const w = new World({ canBump: [] });
    w.peer('a', false, 1000);
    w.connect();
    w.settle();
    w.flushAll();
    return w;
  };
  const evicted = () => {
    const w = peerAhead();
    w.evict();
    return w;
  };

  it('the schedule: a peer far ahead, the client installs and mints nothing, an eviction, one run crashes, both seed and then write: the stamps differ, version, epoch and cites are equal, no law is red; E2 is judged at that point', () => {
    const lived = evicted();
    const resumed = evicted();
    resumed.crash();
    const seeds: Env[] = [];
    const next: Env[] = [];
    for (const w of [lived, resumed]) {
      w.connect();
      w.settle();
      const seed = w.sends.find((e) => e.seed === true)!;
      expect(w.acks.has(seed.version)).toBe(true);
      seeds.push(seed);
      const x = w.write('b', false);
      w.settle();
      expect(w.acks.has(x.version)).toBe(true);
      next.push(x);
      expect(w.violations).toEqual([]);
    }
    const [sa, sb] = seeds as [Env, Env];
    const [a, b] = next as [Env, Env];
    expect(sa.stamp.p).toBeGreaterThan(1000);
    expect(sb.stamp.p).toBeLessThan(1000);
    expect(a.stamp.p).toBeGreaterThan(1000);
    expect(b.stamp.p).toBeLessThan(1000);
    expect([a.version, a.ops[0]!.epoch]).toEqual([b.version, b.ops[0]!.epoch]);
    expect(a.ops[0]!.cites.map((d) => lived.dotName(d))).toEqual(
      b.ops[0]!.cites.map((d) => resumed.dotName(d)),
    );
    const ra = lived.write('', false);
    const rb = resumed.write('', false);
    expect(ra.ops[0]!.cites.map((d) => lived.dotName(d))).toEqual([
      `${OWN}#${sa.version}`,
    ]);
    expect(rb.ops[0]!.cites.map((d) => resumed.dotName(d))).toEqual([
      `${OWN}#${sb.version}`,
    ]);
    expect(e2Of(() => evicted())).toEqual([]);
  });

  it('a held edit after a reboot is stamped above the own stamps only, so below the same edit made by the engine that lived on; version and epoch equal', () => {
    const lived = peerAhead();
    const resumed = peerAhead();
    resumed.crash();
    const a = lived.write('a', false, 0);
    const b = resumed.write('a', false);
    expect(a.version).toBe(b.version);
    expect(a.ops[0]!.epoch).toBe(b.ops[0]!.epoch);
    expect(a.stamp.p).toBeGreaterThan(1000);
    expect(b.stamp.p).toBeLessThan(1000);
    resumed.connect();
    resumed.settle();
    expect(resumed.acks.has(b.version)).toBe(true);
    expect(resumed.violations).toEqual([]);
    expect(e2Of(() => peerAhead())).toEqual([]);
  });

  it('E4.cites: a write citing a peer sibling far ahead is stamped above it', () => {
    const w = peerAhead();
    const x = w.write('a', false);
    w.settle();
    expect(x.ops[0]!.cites.length).toBe(1);
    expect(above(x.stamp, x.ops[0]!.cites[0]!.hlc)).toBe(true);
    expect(w.violations).toEqual([]);
  });

  it("E7's first exception from the registers: a refused bump, then an admitted fork commit at its path that replaces it: the next plain write is stamped 0 and admitted", () => {
    const w = new World({ canBump: [] });
    w.connect();
    w.settle();
    const f = w.fork();
    const refused = w.write('a', true);
    w.settle();
    const replaced = w.write('a', false, f);
    w.settle();
    const x = w.write('a', false);
    w.settle();
    expect(w.refusedVersions.has(refused.version)).toBe(true);
    expect(w.acks.has(replaced.version)).toBe(true);
    expect(x.ops[0]!.epoch).toBe(0);
    expect(w.acks.has(x.version)).toBe(true);
    expect(w.violations).toEqual([]);
  });

  it(
    "E7's first exception from the registers: over the random sweep and the hunts none is new, and of those the historical search granted one is not granted: seed 692, a fork commit that carries the epoch of an admitted write a cut then lost, which the second exception covers",
    () => {
      for (const c of [clean().e7, hunts[0]!().e7, hunts[1]!().e7]) {
        expect(c.both).toBeGreaterThan(0);
        expect(c.registersOnly).toBe(0);
      }
      expect(clean().e7.historyOnly).toBe(1);
      expect(hunts.map((h) => h().e7.historyOnly)).toEqual([0, 0]);
    },
    LONG,
  );

  it("E1's witness is the relay's own: an own write replaced twice, a replay cut keeps it, the next write keeps its epoch", () => {
    const w = new World({ canBump: [] });
    w.peer('a', true);
    w.connect();
    w.settle();
    w.write('a', false);
    w.settle();
    const second = w.write('a', false);
    w.settle();
    w.cut('replay');
    w.connect();
    w.settle();
    const held = w.roomHoldsOwn('a');
    const x = w.write('a', false);
    w.settle();
    expect(second.ops[0]!.epoch).toBe(1);
    expect(held).toBe(true);
    expect(x.ops[0]!.epoch).toBe(1);
    expect(w.violations).toEqual([]);
  });

  it("peers delete too: a peer's delete and a concurrent own delete leave two tombstones, which a replay cut keeps; the recreate is stamped at the own tombstone's epoch", () => {
    const w = new World({ canBump: [] });
    w.peer('a', true);
    w.connect();
    w.settle();
    w.write('a', false);
    w.settle();
    w.peer('a', false, 0, 'delete');
    w.crash();
    const del = w.write('a', false, 'live', 'delete');
    w.connect();
    w.settle();
    w.cut('replay');
    w.connect();
    w.settle();
    const recreate = w.write('a', false);
    w.settle();
    expect(del.ops[0]!.cites).toEqual([]);
    expect(del.ops[0]!.epoch).toBe(1);
    expect(w.acks.has(del.version)).toBe(true);
    expect(w.reached.has('twoDeletesAtCut')).toBe(true);
    expect(recreate.ops[0]!.epoch).toBe(1);
    expect(w.acks.has(recreate.version)).toBe(true);
    expect(w.violations).toEqual([]);
  });

  const early = (crash: boolean) => {
    const w = new World({ canBump: [] });
    w.peer('a', true);
    w.peer('b', true);
    const x = w.write('a', false);
    const y = w.write('b', true, 'live', 'delete');
    w.flushAll();
    if (crash) w.crash();
    return { w, x, y };
  };

  it('a write before the first adoption: no generation until the first adopted binds it, sent after that install and admitted, across a reboot too; E2 holds at that point', () => {
    for (const crash of [false, true]) {
      const { w, x, y } = early(crash);
      expect(epochs(x)).toEqual([['a', 'set', 0]]);
      expect(x.ops[0]!.cites).toEqual([]);
      expect(y.ops[0]!.epoch).toBe(1);
      expect(w.sentAt(x.version)).toBeUndefined();
      w.connect();
      w.settle();
      expect(w.sentT(x.version)!).toBeGreaterThan(w.firstInstallT()!);
      expect(w.acks.has(x.version)).toBe(true);
      expect(w.acks.has(y.version)).toBe(true);
      expect(w.reached.has('writeBeforeAdoption')).toBe(true);
      expect(w.violations).toEqual([]);
      expect(e2Of(() => early(crash).w)).toEqual([]);
    }
  });
});

describe('IMPL resume on opSync: the receipt schedules (model lines 4049-4187)', () => {
  const receiptAtNewGen = () => {
    const w = new World({ canBump: [] });
    w.peer('a', true);
    w.connect();
    w.settle();
    const del = w.write('a', false, 'live', 'delete');
    w.flush();
    w.send();
    w.relay();
    w.cut('replay');
    w.connect();
    w.settle();
    const recreate = w.write('a', false);
    w.settle();
    return { w, del, recreate };
  };

  const receiptSameGen = () => {
    const w = new World({ canBump: [] });
    w.peer('a', true);
    w.connect();
    w.settle();
    const x = w.write('a', false);
    w.flush();
    w.send();
    w.relay();
    w.disconnect();
    w.connect();
    w.settle();
    w.crash();
    const held = w.write('a', false);
    w.connect();
    w.settle();
    return { w, x, held };
  };

  const ackOf = (w: World, version: number) =>
    w.stored().find((s) => s.rec.k === 'acked' && s.rec.version === version)
      ?.rec;

  it('an ack from the relay carries no receipt flag; an ack from the receipts of an install carries it, at the install of another generation and of the one held', () => {
    const relay = new World({ canBump: [] });
    relay.connect();
    relay.settle();
    const env = relay.write('a', false);
    relay.settle();
    expect(ackOf(relay, env.version)).toEqual({
      k: 'acked',
      version: env.version,
    });
    const other = receiptAtNewGen();
    expect(ackOf(other.w, other.del.version)).toEqual({
      k: 'acked',
      version: other.del.version,
      receipt: true,
    });
    const same = receiptSameGen();
    expect(ackOf(same.w, same.x.version)).toEqual({
      k: 'acked',
      version: same.x.version,
      receipt: true,
    });
  });

  it('a receipt ack at the install of another generation raises nothing: the recreate after the replay cut dropped the tombstone is stamped 0 and admitted', () => {
    const ok = receiptAtNewGen();
    expect(ok.del.ops[0]!.epoch).toBe(1);
    expect(ok.w.acks.has(ok.del.version)).toBe(true);
    expect(ok.recreate.ops[0]!.epoch).toBe(0);
    expect(ok.w.acks.has(ok.recreate.version)).toBe(true);
    expect(ok.w.violations).toEqual([]);
  });

  it('a receipt ack at an install of the generation held counts: a held edit after a reboot is stamped at its epoch', () => {
    const ok = receiptSameGen();
    expect(ok.x.ops[0]!.epoch).toBe(1);
    expect(ok.held.ops[0]!.cites).toEqual([]);
    expect(ok.held.ops[0]!.epoch).toBe(1);
    expect(ok.w.acks.has(ok.held.version)).toBe(true);
    expect(ok.w.violations).toEqual([]);
  });

  it('an acked write at one path and an acked delete at another, a crash, a held edit: stamped at the acked epoch; E2 holds', () => {
    const ackedThenHeld = () => {
      const w = new World({ canBump: [] });
      w.peer('a', true);
      w.connect();
      w.settle();
      w.write('a', false);
      w.settle();
      w.write('b', false, 'live', 'delete');
      w.settle();
      return w;
    };
    const w = ackedThenHeld();
    w.crash();
    const held = w.write('a', false);
    w.connect();
    w.settle();
    expect(held.ops[0]!.epoch).toBe(1);
    expect(w.violations).toEqual([]);
    expect(e2Of(ackedThenHeld)).toEqual([]);
  });

  it(
    `the receipt generator: E1 to E7 hold, E2 included, over ${RECEIPT_SEEDS} seeds; both of the gate's schedules are reached in at least 20 seeds each`,
    () => {
      const r = receipts();
      expect(r.examples).toEqual([]);
      expect(r.reached.get('receiptAckAcrossCut') ?? 0).toBeGreaterThanOrEqual(
        20,
      );
      expect(r.reached.get('receiptAckHeld') ?? 0).toBeGreaterThanOrEqual(20);
      expect(r.oldGen.filter((x) => !x.tombstone)).toEqual([]);
    },
    LONG,
  );
});

describe('IMPL resume on opSync: envelopes with two ops (model lines 4277-4348)', () => {
  const pairAcked = () => {
    const w = new World({ canBump: [] });
    w.peer('a', true);
    w.connect();
    w.settle();
    const pair = w.write('b', false, 'live', 'set', 'a');
    w.settle();
    w.crash();
    const held = w.write('b', false, 'live', 'set', 'a');
    w.connect();
    w.settle();
    return { w, pair, held };
  };

  const pairPending = () => {
    const w = new World({ canBump: [] });
    w.peer('a', true);
    const f = w.fork();
    w.connect();
    w.settle();
    const pair = w.write('b', false, 'live', 'set', 'a');
    w.flush();
    const stale = w.write('b', false, f, 'set', 'a');
    w.settle();
    return { w, pair, stale };
  };

  it('each op stamped by the stamping rule at its own path; the fold counts each op, acked or pending', () => {
    const ok = pairAcked();
    expect(epochs(ok.pair)).toEqual([
      ['b', 'set', 0],
      ['a', 'set', 1],
    ]);
    expect(ok.w.acks.has(ok.pair.version)).toBe(true);
    expect(epochs(ok.held)).toEqual([
      ['b', 'set', 0],
      ['a', 'set', 1],
    ]);
    expect(ok.w.acks.has(ok.held.version)).toBe(true);
    expect(ok.w.violations).toEqual([]);
    const pend = pairPending();
    expect(pend.stale.ops[1]!.cites).toEqual([]);
    expect(pend.stale.ops[1]!.epoch).toBe(1);
    expect(pend.w.acks.has(pend.stale.version)).toBe(true);
    expect(pend.w.violations).toEqual([]);
  });

  it('the relay judges every op: a bumped envelope whose first op may bump and whose second may not is refused whole', () => {
    const w = new World({ canBump: ['a'] });
    w.connect();
    w.settle();
    const pair = w.write('a', true, 'live', 'set', 'b');
    w.settle();
    expect(epochs(pair)).toEqual([
      ['a', 'set', 1],
      ['b', 'set', 1],
    ]);
    expect(w.refusedVersions.has(pair.version)).toBe(true);
    expect(w.roomHoldsOwn('a')).toBe(false);
    expect(w.violations).toEqual([]);
  });
});

// ---------------------------------------------------------------- this suite's own schedules (not in the model)

describe('IMPL resume on opSync: generated clears and the evidence order (seams)', () => {
  const clearInFork = () => {
    const w = new World({ canBump: ['a'] });
    w.peer('a', true);
    const f0 = w.fork();
    w.connect();
    w.settle();
    const f = w.fork();
    const one = w.write('a', true, f0);
    const two = w.write('a', true, f0);
    w.settle();
    const root = w.write('', false, f);
    w.settle();
    return { w, one, two, root };
  };

  it("a root write in a fork that observed the peer's sibling at 'a' but not the own bumps there generates a clear at 'a', stamped at the own epoch the holder gives, and admitted", () => {
    const ok = clearInFork();
    expect(epochs(ok.one)).toEqual([['a', 'set', 1]]);
    expect(epochs(ok.two)).toEqual([['a', 'set', 2]]);
    expect(ok.w.acks.has(ok.two.version)).toBe(true);
    expect(epochs(ok.root)).toEqual([
      ['', 'set', 0],
      ['a', 'clear', 2],
    ]);
    expect(ok.root.ops[1]!.cites.map((d) => ok.w.dotName(d))).toEqual([
      expect.stringMatching(/^p@/),
    ]);
    expect(ok.w.acks.has(ok.root.version)).toBe(true);
    expect(ok.w.violations).toEqual([]);
  });

  const evidenceOrder = (variant: Variant) => {
    const w = new World({ canBump: [], variant });
    w.peer('a', false);
    const bumped = w.write('a', true);
    w.flush();
    w.connect();
    w.settle();
    w.snap();
    w.settle();
    const late = w.write('a', false);
    w.settle();
    return { w, bumped, late };
  };

  it('the evidence is read before the hydrate: a pending bump replayed over the snapshot and then refused is not evidence, so after the snapshot that removes it a plain write is stamped 0 and admitted; read after the replay it is, and the plain write is refused', () => {
    const ok = evidenceOrder('none');
    expect(ok.bumped.ops[0]!.epoch).toBe(1);
    expect(ok.w.refusedVersions.has(ok.bumped.version)).toBe(true);
    expect(ok.late.ops[0]!.epoch).toBe(0);
    expect(ok.w.acks.has(ok.late.version)).toBe(true);
    expect(ok.w.violations).toEqual([]);
    const bad = evidenceOrder('evidenceAfterHydrate');
    expect(bad.late.ops[0]!.epoch).toBe(1);
    expect(bad.w.refusedVersions.has(bad.late.version)).toBe(true);
    expect(lawsOf(bad.w)).toEqual(['E5', 'E7']);
  });
});
