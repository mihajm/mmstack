import type { Hlc, RegisterCheckpoint, VersionRange } from './wire';

/**
 * The admitted versions of one origin, as disjoint inclusive ranges in ascending order: the
 * relay's admission evidence. A version inside a range was admitted and its resend is an
 * acknowledgement; a version above the maximum is new; a version below the maximum that no
 * range holds was never admitted. In practice one range grows from 1 — a hole appears only
 * where a version was refused — so this stays a few numbers per origin.
 */
export type Ranges = {
  has(version: number): boolean;
  /** Record an admitted version; false when it was already there. */
  add(version: number): boolean;
  /** The highest admitted version, 0 when none. */
  max(): number;
  /** The end of the first range, the origin's first contiguous run of admitted versions, or 0. */
  prefix(): number;
  toJSON(): readonly VersionRange[];
};

export function createRanges(initial: readonly VersionRange[] = []): Ranges {
  let ranges: [number, number][] = initial
    .map(([a, b]) => [a, b] as [number, number])
    .sort((x, y) => x[0] - y[0]);
  const indexOf = (v: number): number => {
    for (let i = 0; i < ranges.length; i++) {
      if (v < ranges[i][0]) return -1;
      if (v <= ranges[i][1]) return i;
    }
    return -1;
  };
  return {
    has: (v) => indexOf(v) >= 0,
    add: (v) => {
      if (indexOf(v) >= 0) return false;
      ranges.push([v, v]);
      ranges.sort((x, y) => x[0] - y[0]);
      const merged: [number, number][] = [];
      for (const r of ranges) {
        const last = merged[merged.length - 1];
        if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
        else merged.push(r);
      }
      ranges = merged;
      return true;
    },
    max: () => (ranges.length ? ranges[ranges.length - 1][1] : 0),
    prefix: () => (ranges.length ? ranges[0][1] : 0),
    toJSON: () => ranges.map(([a, b]) => [a, b] as const),
  };
}

const laterThan = (a: Hlc, b: Hlc): boolean =>
  a.p > b.p || (a.p === b.p && a.l > b.l);

/** A room's admission evidence as it is held while the room runs. */
export type AdmissionEvidence = {
  readonly ranges: Map<string, Ranges>;
  readonly settled: Map<string, Hlc>;
  /** The first stamp admitted from each origin in this generation: the settled exemption's floor. */
  readonly firstStamps?: Map<string, Hlc>;
  /** The highest stamp ever admitted from each origin, across generations: the next cut's `preCutMax`. */
  readonly everMax?: Map<string, Hlc>;
  /** Admitted versions per origin over the lineage, kept across cuts. */
  readonly receipts?: Map<string, Ranges>;
  /** The origins that keep no outbox, each with the index of the generation it last wrote in. */
  readonly passing?: Map<string, number>;
};

/**
 * Records one admitted envelope in a room's evidence: its version joins the origin's ranges, and
 * the origin's settled stamp becomes this envelope's when its version is the highest admitted. The
 * relay runs this on every envelope it sequences; anything that rebuilds a room from a checkpoint
 * and the envelopes admitted since (recovery) runs the same step over them, in sequence order,
 * so the two cannot drift apart. The envelope that cuts a generation is not recorded: it belongs
 * to the generation it closed.
 *
 * `writer` keeps `evidence.passing`: `passing` is what the writer's hello said, `generation` the
 * index of the open generation. An origin is listed at its first write, and leaves the list when it
 * writes with an outbox. A host that stores, with each envelope, whether its origin was listed in
 * `generation.passing` at the commit can hand that back here as `passing`: the list comes out the
 * same.
 */
export function recordAdmission(
  evidence: AdmissionEvidence,
  env: {
    readonly origin: string;
    readonly version: number;
    readonly hlc: Hlc;
    readonly instance?: string;
  },
  writer?: { readonly passing: boolean; readonly generation: number },
): void {
  if (evidence.passing && writer) {
    if (!writer.passing) evidence.passing.delete(env.origin);
    else if (evidence.receipts && !evidence.receipts.has(env.origin))
      evidence.passing.set(env.origin, writer.generation);
  }
  if (evidence.firstStamps && !evidence.firstStamps.has(env.origin)) {
    evidence.firstStamps.set(env.origin, env.hlc);
  }
  const max = evidence.everMax?.get(env.origin);
  if (evidence.everMax && (!max || laterThan(env.hlc, max)))
    evidence.everMax.set(env.origin, env.hlc);
  if (evidence.receipts) {
    let got = evidence.receipts.get(env.origin);
    if (!got) evidence.receipts.set(env.origin, (got = createRanges()));
    got.add(env.version);
  }
  let held = evidence.ranges.get(env.origin);
  if (!held) evidence.ranges.set(env.origin, (held = createRanges()));
  held.add(env.version);
  // a version below the maximum is refused as out of order before it gets here, so nothing of
  // this origin at or below the highest admitted version can arrive any more, a hole included
  if (held.max() === env.version) evidence.settled.set(env.origin, env.hlc);
}

/**
 * The number of cuts an origin with no outbox may be silent for, as the relay reads
 * `compaction.origins.afterCuts`: an integer of 1 or more, or nothing is ever dropped.
 */
export const originLimitOf = (
  afterCuts: number | undefined,
): number | undefined =>
  afterCuts !== undefined && Number.isInteger(afterCuts) && afterCuts >= 1
    ? afterCuts
    : undefined;

/** The origins with a trace in registers: a sibling, or a watermark entry. */
export const tracedIn = (
  registers: readonly RegisterCheckpoint[],
): Set<string> => {
  const out = new Set<string>();
  for (const r of registers) {
    for (const s of r.siblings) out.add(s.origin);
    for (const origin of Object.keys(r.water)) out.add(origin);
  }
  return out;
};

/**
 * What a cut does to the origins that keep no outbox. An origin that wrote in the generation the
 * cut closes is as young as that generation. With a limit, an origin silent for longer, and with
 * no trace in the seed, is forgotten: its receipts, its `preCutMax` and its place in `passing` go.
 * Answers the room's `floor` after the cut, raised only when somebody was forgotten.
 *
 * The relay runs this at every cut, before it clears `ranges`. A host that rebuilds a cut's record
 * from its rows runs the same step over what it holds, so the two cannot drift apart.
 */
export function cutOrigins(
  evidence: {
    /** The versions admitted in the generation the cut closes. */
    readonly ranges: ReadonlyMap<string, unknown>;
    readonly receipts: Map<string, unknown>;
    readonly passing: Map<string, number>;
    /** The new generation's `preCutMax`, still holding every origin. */
    readonly preCutMax: Map<string, Hlc>;
  },
  cut: {
    /** The index of the generation the cut closes. */
    readonly closed: number;
    /** The room's `floor` before the cut. */
    readonly floor: number;
    /** The registers the new generation starts from. */
    readonly seed: readonly RegisterCheckpoint[];
    /** The relay's `compaction.origins.afterCuts`. */
    readonly afterCuts?: number;
  },
): number {
  for (const origin of evidence.passing.keys())
    if (evidence.ranges.has(origin)) evidence.passing.set(origin, cut.closed);
  const limit = originLimitOf(cut.afterCuts);
  if (limit === undefined) return cut.floor;
  const oldest = cut.closed + 1 - limit;
  let traced: Set<string> | undefined;
  let floor = cut.floor;
  for (const [origin, last] of [...evidence.passing]) {
    if (last >= oldest) continue;
    traced ??= tracedIn(cut.seed);
    if (traced.has(origin)) continue;
    evidence.receipts.delete(origin);
    evidence.preCutMax.delete(origin);
    evidence.passing.delete(origin);
    // only a room that dropped an origin stops answering for the clients that were away
    floor = Math.max(floor, oldest);
  }
  // an origin with a stamp and no receipts came from a document the host gave. It stays: its
  // client can still hold the write that document showed, and nothing would tell it
  return floor;
}
