import {
  admits,
  createRanges,
  recordAdmission,
  type CoverContext,
  type Dot,
  type GenerationReason,
  type Hlc,
  type Key,
  type OpEnvelope,
  type Ranges,
  type Receipts,
  type RegisterStore,
  type StoreOp,
  type TailPolicy,
  type VersionRange,
} from '@mmstack/mesh-protocol';
import { compareHlc } from '@mmstack/primitives/core';
import type { Intent } from './session-journal';

export type { Intent } from './session-journal';

/**
 * The client half of a room generation: the record fields a snapshot welcome carries, the admission
 * evidence the client keeps for its pre-check, and the pure decisions the session takes on them
 * (which welcome to install, what a new generation does with the pending tail, whether a replayed
 * envelope may be sent, when a member is ready for a consensus cut). Nothing here touches a socket,
 * a store or a timer, so a harness can drive the same decisions the session does.
 */

/** The immutable fields of the installed generation, as the client keeps them in its record. */
export type InstalledGeneration = {
  readonly instance: string;
  readonly index: number;
  readonly reason: GenerationReason;
  readonly policy: TailPolicy;
  readonly extent: Readonly<Record<string, Readonly<Record<string, Hlc>>>>;
  readonly preCutMax: Readonly<Record<string, Hlc>>;
  /** The seq of the snapshot welcome that installed it (or a later one of the same generation). */
  readonly seq: number;
};

/**
 * The admission evidence of the installed generation as this client knows it: the welcome's ranges,
 * settled vector and first stamps, then every envelope the client ingests (its own included).
 * A lead or lag against the relay's view only ever yields a refusal the client lands as a conflict.
 */
export type ClientAdmission = {
  readonly ranges: Map<string, Ranges>;
  readonly settled: Map<string, Hlc>;
  readonly firstStamps: Map<string, Hlc>;
};

/** The serializable form of {@link ClientAdmission}. */
export type ClientAdmissionRecord = {
  readonly ranges: Readonly<Record<string, readonly VersionRange[]>>;
  readonly settled: Readonly<Record<string, Hlc>>;
  readonly firstStamps: Readonly<Record<string, Hlc>>;
};

export const emptyAdmission = (): ClientAdmission => ({
  ranges: new Map(),
  settled: new Map(),
  firstStamps: new Map(),
});

/** The admission evidence a snapshot welcome carries, as of its seq. */
export const admissionOf = (src: ClientAdmissionRecord): ClientAdmission => ({
  ranges: new Map(
    Object.entries(src.ranges).map(([o, r]) => [o, createRanges(r)]),
  ),
  settled: new Map(Object.entries(src.settled)),
  firstStamps: new Map(Object.entries(src.firstStamps)),
});

/** How one envelope reaches the client's admission evidence: see {@link admitLocal}. */
export type LocalAdmission = 'admitted' | 'duplicate' | 'below-max';

/**
 * The stamp an origin's next admitted write must be above: the later of its settled stamp in the
 * generation and the generation's `preCutMax`, or undefined when neither names it.
 */
export function lastStampOf(
  preCutMax: Readonly<Record<string, Hlc>>,
  a: Pick<ClientAdmission, 'settled'>,
  origin: string,
): Hlc | undefined {
  const done = a.settled.get(origin);
  const pre = Object.hasOwn(preCutMax, origin) ? preCutMax[origin] : undefined;
  if (!done) return pre;
  return pre && compareHlc(done, pre) <= 0 ? pre : done;
}

/**
 * Per origin, the stamp at or below which nothing new can be admitted: {@link lastStampOf} for every
 * origin either source names. What the client collects its registers with, as the relay does.
 */
export function collectionBound(
  preCutMax: Readonly<Record<string, Hlc>>,
  a: Pick<ClientAdmission, 'settled'>,
): Record<string, Hlc> {
  const out: Record<string, Hlc> = { ...preCutMax };
  for (const origin of a.settled.keys()) {
    const last = lastStampOf(preCutMax, a, origin);
    if (last) out[origin] = last;
  }
  return out;
}

/**
 * One envelope reaches this client's view (its own emission, a relay delivery, a replayed or
 * re-applied own write). A version it already holds is a `'duplicate'`. One it does not hold, below
 * its origin's held maximum, is `'below-max'`: on a relay delivery that means the feed broke the
 * origin's order. So is one stamped at or below the origin's last stamp ({@link lastStampOf}, with
 * the generation's `preCutMax`): the relay refuses it the same way. Neither is recorded. Otherwise
 * the version joins the evidence exactly as the relay records it (`'admitted'`).
 */
export function admitLocal(
  a: ClientAdmission,
  env: { readonly origin: string; readonly version: number; readonly hlc: Hlc },
  preCutMax: Readonly<Record<string, Hlc>> = {},
): LocalAdmission {
  const held = a.ranges.get(env.origin);
  if (held?.has(env.version)) return 'duplicate';
  if (held && env.version < held.max()) return 'below-max';
  // stamps rise with versions: what collection drops is bounded by the last admitted stamp
  const last = lastStampOf(preCutMax, a, env.origin);
  if (last && compareHlc(env.hlc, last) <= 0) return 'below-max';
  recordAdmission(a, env);
  return 'admitted';
}

/**
 * Whether a snapshot's evidence rules an own pending write out for the generation it installs: its
 * version is below its origin's maximum there, or its stamp is at or below the origin's last stamp
 * there (from `preCutMax`). The relay would never admit it, so it is never replayed.
 */
export function ruledOut(
  preCutMax: Readonly<Record<string, Hlc>>,
  a: ClientAdmission,
  env: { readonly origin: string; readonly version: number; readonly hlc: Hlc },
): boolean {
  const held = a.ranges.get(env.origin);
  if (held && env.version < held.max()) return true;
  const last = lastStampOf(preCutMax, a, env.origin);
  return !!last && compareHlc(env.hlc, last) <= 0;
}

/** The context `admits` reads: the installed record's extent and preCutMax, the client's evidence. */
export const coverContext = (
  gen: Pick<InstalledGeneration, 'extent' | 'preCutMax'>,
  a: ClientAdmission,
): CoverContext => ({
  extent: gen.extent,
  preCutMax: gen.preCutMax,
  firstStamp: (origin) => a.firstStamps.get(origin),
  settled: (origin) => a.settled.get(origin),
});

/**
 * The replay pre-check: every cite of `env` (its own dot excepted) the installed state does not
 * cover, by the same `admits` the relay runs, over the client's register store. An envelope with
 * an uncovered cite is never sent; it is a conflict.
 */
export function uncoveredCites(
  store: RegisterStore,
  ctx: CoverContext,
  env: OpEnvelope,
): { readonly path: readonly Key[]; readonly dot: Dot }[] {
  const out: { path: readonly Key[]; dot: Dot }[] = [];
  for (const op of env.ops) {
    for (const dot of op.cites ?? []) {
      if (
        dot.origin === env.origin &&
        dot.hlc.p === env.hlc.p &&
        dot.hlc.l === env.hlc.l
      )
        continue;
      if (!admits(store, ctx, op.path, dot)) out.push({ path: op.path, dot });
    }
  }
  return out;
}

/** What the client knows of its installed generation when a snapshot welcome arrives. */
export type WelcomeFence = {
  readonly index: number;
  readonly instance: string | undefined;
  /** The seq of the installed snapshot. */
  readonly seq: number;
  /** The highest seq of a relay-delivered envelope of this generation, deduplicated or not. */
  readonly maxSeq: number;
};

/**
 * Which snapshot welcome installs. A newer generation (higher index) always does. One of the
 * installed generation does when it is not older than the installed snapshot (`stale` otherwise)
 * and not older than relay traffic already delivered (`older-than-traffic`): installing it would
 * replace that traffic with an earlier state. Anything else is stale.
 */
export function welcomeVerdict(
  installed: WelcomeFence,
  msg: {
    readonly index: number;
    readonly instance: string;
    readonly seq: number;
  },
): 'newer' | 'same' | 'stale' | 'older-than-traffic' {
  if (msg.index > installed.index) return 'newer';
  if (msg.instance !== installed.instance || msg.seq < installed.seq)
    return 'stale';
  if (msg.seq < installed.maxSeq) return 'older-than-traffic';
  return 'same';
}

/** A pending envelope of an earlier generation, as the tail policy reads it. */
type Pending = {
  readonly env: Pick<OpEnvelope, 'origin' | 'instance' | 'version'> & {
    readonly hlc?: Hlc;
    readonly ops?: readonly { readonly cites?: readonly Dot[] }[];
  };
};

const dotKey = (origin: string, hlc: Hlc): string =>
  `${origin} ${hlc.p} ${hlc.l}`;

/**
 * The replay order of a pending tail: each origin's entries by version, and an entry after every
 * entry of the tail whose dot it cites (a write made after a restart cites the restored tail).
 * Among the entries free to go, the lowest version goes first, then the lower origin. Causality
 * only: no clock is compared across origins.
 */
function causalOrder<T extends Pending>(pending: readonly T[]): T[] {
  const byVersion = [...pending].sort(
    (a, b) =>
      a.env.version - b.env.version || (a.env.origin < b.env.origin ? -1 : 1),
  );
  const at = new Map<string, number>();
  byVersion.forEach((t, i) => {
    if (t.env.hlc) at.set(dotKey(t.env.origin, t.env.hlc), i);
  });
  const before = byVersion.map(() => new Set<number>());
  const lastOf = new Map<string, number>();
  byVersion.forEach((t, i) => {
    const prev = lastOf.get(t.env.origin);
    if (prev !== undefined) before[i].add(prev);
    lastOf.set(t.env.origin, i);
    for (const op of t.env.ops ?? [])
      for (const c of op.cites ?? []) {
        const j = at.get(dotKey(c.origin, c.hlc));
        if (j !== undefined && j !== i) before[i].add(j);
      }
  });
  const done = new Set<number>();
  const out: T[] = [];
  while (out.length < byVersion.length) {
    let next = byVersion.findIndex(
      (_, i) => !done.has(i) && [...before[i]].every((j) => done.has(j)),
    );
    // honest stamps cite only earlier dots, so no cycle; a forged one falls back to version order
    if (next < 0) next = byVersion.findIndex((_, i) => !done.has(i));
    done.add(next);
    out.push(byVersion[next]);
  }
  return out;
}

/**
 * A new generation's first step with the pending tail: in causal order (each origin's entries by
 * version, an entry after every entry of the tail it cites), an envelope whose version
 * the receipts of its origin hold — in ANY generation — was admitted and is never resent; the rest
 * is kept for the tail policy. Membership is instance-agnostic: a replayed envelope carries the
 * current instance, so the relay receipts it there while the tail entry still names the generation
 * it was authored in, and a crash between the wire and the record would otherwise replay it again
 * after the next cut. An origin's versions never repeat (the counter runs through replay; a restart
 * that loses it mints a new origin), so the version alone identifies the write.
 */
export function trimByReceipts<T extends Pending>(
  pending: readonly T[],
  receipts: Receipts,
): { readonly trimmed: T[]; readonly keep: T[] } {
  const sorted = causalOrder(pending);
  const trimmed: T[] = [];
  const keep: T[] = [];
  for (const t of sorted) {
    if (receiptsHold(receipts, t.env.origin, t.env.version)) trimmed.push(t);
    else keep.push(t);
  }
  return { trimmed, keep };
}

/** Whether a welcome's receipts name a version of an origin: it was admitted somewhere in the lineage. */
export const receiptsHold = (
  receipts: Receipts,
  origin: string,
  version: number,
): boolean =>
  (receipts[origin] ?? []).some(
    ([from, to]) => from <= version && version <= to,
  );

/**
 * A member's readiness for a consensus cut: it pressed Compact, it is connected, and nothing it
 * wrote is outstanding (its outbox empty, no replay running). A conflict is never outstanding: it
 * is out of the outbox the moment it is classified.
 */
export const readyValue = (s: {
  readonly pressed: boolean;
  readonly connected: boolean;
  readonly replaying: boolean;
  readonly outstanding: number;
}): boolean => s.pressed && s.connected && !s.replaying && s.outstanding === 0;

/**
 * The authored intent of an envelope: its raw op list and one bump flag, what a re-author rebuilds
 * from. The raws are the stamped ops without their expansion clears (a diffed write never emits a
 * `clear` of its own, so every `clear` is one) and without cites, epoch and stamps, which say what
 * was met when it was written. The envelope bumped when
 * an op's epoch rises above the register baseline at its path as the client held it before the
 * envelope (the relay's own test for a bump).
 */
export function intentOf(
  env: OpEnvelope,
  baseline: (path: readonly Key[]) => number,
): Intent {
  const raws: StoreOp[] = [];
  let bump = false;
  for (const op of env.ops) {
    if ((op.epoch ?? 0) > baseline(op.path)) bump = true;
    if (op.kind === 'clear') continue;
    const raw: Record<string, unknown> = { ...op };
    delete raw['cites'];
    delete raw['epoch'];
    delete raw['st'];
    raws.push(raw as StoreOp);
  }
  return { raws, bump };
}
