import {
  compareHlc,
  type Hlc,
  type OpEnvelope,
  type StoreOp,
  validateEnvelope,
} from '@mmstack/primitives/core';

/** The authored intent of an own envelope: its raw ops and one bump flag, what a re-author rebuilds from. */
export type Intent = {
  readonly raws: readonly StoreOp[];
  readonly bump: boolean;
};

/** A register path, as an op names it. */
export type JournalPath = readonly (string | number)[];

/** An epoch at a path. */
export type PathEpoch = {
  readonly path: JournalPath;
  readonly epoch: number;
};

/** A room generation as a welcome names it. */
export type JournalGeneration = {
  readonly lineage: string;
  readonly instance: string;
  readonly index: number;
  readonly replayBase: number;
};

/** The generation an own write belongs to: the one the journal held when the write was recorded. */
export type JournalBinding = {
  readonly lineage: string;
  readonly instance: string;
  readonly index: number;
};

/** Every terminal verdict an own write can get. */
export const JOURNAL_VERDICTS = [
  'discarded',
  'expired',
  'uncovered',
  'citation',
  'epoch-bump',
  'schema',
  'order',
  'compacting',
  'subsumed',
  'seeded',
  'fenced',
  'superseded',
  'incompatible',
] as const;

/** A terminal verdict on an own write. */
export type JournalVerdict = (typeof JOURNAL_VERDICTS)[number];

const CONFLICT_VERDICTS: readonly JournalVerdict[] = [
  'uncovered',
  'citation',
  'epoch-bump',
];
const UNSTORED_VERDICTS: readonly JournalVerdict[] = [
  'discarded',
  'expired',
  'schema',
  'order',
  'compacting',
  'incompatible',
];

/** Whether a verdict leaves the write held as a conflict the application answers. */
export const isConflictVerdict = (v: JournalVerdict): boolean =>
  CONFLICT_VERDICTS.includes(v);

/** Whether a verdict lists the write among those that were not stored. */
export const isUnstoredVerdict = (v: JournalVerdict): boolean =>
  UNSTORED_VERDICTS.includes(v);

/** One fact the client must not lose, as the journal stores it. */
export type JournalRecord =
  /** The journal's origin, minted once when the journal is created. */
  | { readonly k: 'born'; readonly origin: string }
  /** An own envelope as minted, with the intent it was stamped from. */
  | { readonly k: 'write'; readonly env: OpEnvelope; readonly intent: Intent }
  /**
   * A seed envelope, the versions of the pending writes it carries, the versions of the refused writes (held
   * conflicts and writes not stored) whose content it carries, and the schema version of the boot that minted it
   * (absent reads as 0).
   */
  | {
      readonly k: 'seed';
      readonly env: OpEnvelope;
      readonly carried: readonly number[];
      readonly conflicts: readonly number[];
      readonly schema?: number;
    }
  /**
   * An installed or bound generation. `evidence` is what an installed snapshot holds of the client's own writes:
   * present for a snapshot install, empty for an empty welcome, absent for a delta or an up-to-date welcome.
   */
  | {
      readonly k: 'adopted';
      readonly gen: JournalGeneration;
      readonly evidence?: readonly PathEpoch[];
    }
  /** An own write the relay admitted; `receipt` when a welcome's receipts named it. */
  | {
      readonly k: 'acked';
      readonly origin: string;
      readonly version: number;
      readonly receipt?: true;
    }
  /** A terminal verdict on an own write. */
  | {
      readonly k: 'judged';
      readonly origin: string;
      readonly version: number;
      readonly verdict: JournalVerdict;
    }
  /** The application's answer to a held conflict, with the version of the replacement write when it re-authored. */
  | {
      readonly k: 'answered';
      readonly origin: string;
      readonly version: number;
      readonly how: 'discard' | 'reauthor';
      readonly replacement: number | null;
    }
  /** The application dismissed a write that was not stored. */
  | {
      readonly k: 'reported';
      readonly origin: string;
      readonly version: number;
      readonly verdict: JournalVerdict;
    };

/**
 * An own write the state still holds: pending (no verdict), held as a conflict, or not stored and not dismissed.
 * `intent` is null for a seed; `bind` is null until the first generation is adopted.
 */
export type JournalEntry = {
  readonly env: OpEnvelope;
  readonly intent: Intent | null;
  readonly bind: JournalBinding | null;
  readonly verdict: JournalVerdict | null;
};

/**
 * The pending seed: its version, what it carries, and the schema version it was minted with. `conflicts` lists the
 * refused writes whose content it carries that the state still holds with their verdict.
 */
export type JournalSeed = {
  readonly version: number;
  readonly carried: readonly number[];
  readonly conflicts: readonly number[];
  readonly schema: number;
};

/**
 * A seed the relay refused whose fate is not decided yet: the pending writes it parked and the refused writes it
 * carried that the state still holds with their verdict. Every own write recorded until the next adoption joins
 * what it parked.
 */
export type JournalLostSeed = {
  readonly version: number;
  readonly parked: readonly number[];
  readonly conflicts: readonly number[];
};

/**
 * What the client knows about its own writes, as plain JSON data. It holds no settled write: an acknowledged write
 * leaves it at once, a judged one once nothing still needs it.
 */
export type JournalState = {
  readonly origin: string | null;
  /** The highest version of any own write or seed recorded. */
  readonly versionHigh: number;
  /** The highest stamp of any own write or seed recorded. */
  readonly clockHigh: Hlc | null;
  readonly gen: JournalGeneration | null;
  /** Whether the last adoption changed the generation. */
  readonly changed: boolean;
  /** What the installed snapshot of the current generation held of the client's own writes. */
  readonly evidence: readonly PathEpoch[];
  /** Per path, the highest epoch of the acknowledged own writes that count toward the floor. */
  readonly settled: readonly PathEpoch[];
  /** Own writes in the order they were recorded. */
  readonly entries: readonly JournalEntry[];
  /** The pending writes a seed carries: they count toward no floor. */
  readonly carried: readonly number[];
  readonly seed: JournalSeed | null;
  readonly lost: JournalLostSeed | null;
};

/** The state of a journal that holds no record. */
export const INITIAL_JOURNAL_STATE: JournalState = {
  origin: null,
  versionHigh: 0,
  clockHigh: null,
  gen: null,
  changed: false,
  evidence: [],
  settled: [],
  entries: [],
  carried: [],
  seed: null,
  lost: null,
};

// one register per path: a numeric segment and its string form are one path
const pathKey = (path: JournalPath): string =>
  path.map(String).join(String.fromCharCode(0x1f));

const raise = (
  xs: readonly PathEpoch[],
  path: JournalPath,
  epoch: number,
): readonly PathEpoch[] => {
  const key = pathKey(path);
  const old = xs.find((x) => pathKey(x.path) === key);
  if (old ? old.epoch >= epoch : epoch <= 0) return xs;
  return [...xs.filter((x) => pathKey(x.path) !== key), { path, epoch }];
};

const bindingOf = (g: JournalGeneration | null): JournalBinding | null =>
  g && { lineage: g.lineage, instance: g.instance, index: g.index };

const higherClock = (a: Hlc | null, b: Hlc): Hlc =>
  a && compareHlc(a, b) >= 0 ? a : { p: b.p, l: b.l };

const indexOf = (s: JournalState, origin: string, version: number): number =>
  origin === s.origin
    ? s.entries.findIndex((e) => e.env.version === version)
    : -1;

const pendingSet = (s: JournalState): Set<number> =>
  new Set(
    s.entries.filter((e) => e.verdict === null).map((e) => e.env.version),
  );

function parkedVersions(s: JournalState): number[] {
  const seed = s.seed;
  if (!seed) return [];
  const at = s.entries.findIndex((e) => e.env.version === seed.version);
  const carried = new Set(seed.carried);
  return s.entries
    .filter(
      (e, i) =>
        e.verdict === null &&
        (carried.has(e.env.version) || (at >= 0 && i > at)),
    )
    .map((e) => e.env.version);
}

function place(s: JournalState, r: JournalRecord & { env: OpEnvelope }): void {
  const what = `a ${r.k} record of origin ${JSON.stringify(r.env.origin)} version ${r.env.version}`;
  const why =
    s.origin === null
      ? 'the journal has no origin yet'
      : r.env.origin !== s.origin
        ? `the journal's origin is ${JSON.stringify(s.origin)}`
        : s.entries.some((e) => e.env.version === r.env.version)
          ? 'the journal already holds a write of that version'
          : r.k === 'seed' && s.seed !== null
            ? `the seed of version ${s.seed.version} is still pending`
            : null;
  if (why) throw new Error(`[@mmstack/mesh] cannot fold ${what}: ${why}`);
}

function recorded(
  s: JournalState,
  env: OpEnvelope,
  intent: Intent | null,
): JournalState {
  return {
    ...s,
    versionHigh: Math.max(s.versionHigh, env.version),
    clockHigh: higherClock(s.clockHigh, env.hlc),
    entries: [
      ...s.entries,
      { env, intent, bind: bindingOf(s.gen), verdict: null },
    ],
  };
}

function step(s: JournalState, r: JournalRecord): JournalState {
  switch (r.k) {
    case 'born':
      return s.origin === null ? { ...s, origin: r.origin } : s;
    case 'write': {
      place(s, r);
      const out = recorded(s, r.env, r.intent);
      return s.lost
        ? {
            ...out,
            lost: { ...s.lost, parked: [...s.lost.parked, r.env.version] },
          }
        : out;
    }
    case 'seed': {
      place(s, r);
      const out = recorded(s, r.env, null);
      return {
        ...out,
        carried: [
          ...s.carried,
          ...r.carried.filter((v) => !s.carried.includes(v)),
        ],
        seed: {
          version: r.env.version,
          carried: [...r.carried],
          conflicts: [...r.conflicts],
          schema: r.schema ?? 0,
        },
        lost: null,
      };
    }
    case 'adopted': {
      const changed = s.gen === null || s.gen.instance !== r.gen.instance;
      const gen = { ...r.gen };
      const bind = bindingOf(gen);
      return {
        ...s,
        gen,
        changed,
        evidence: changed
          ? (r.evidence ?? []).map((x) => ({ ...x }))
          : s.evidence,
        settled: changed ? [] : s.settled,
        entries: s.entries.map((e) => (e.bind === null ? { ...e, bind } : e)),
        lost: null,
      };
    }
    case 'acked': {
      const i = indexOf(s, r.origin, r.version);
      const e = i < 0 ? undefined : s.entries[i];
      if (!e || e.verdict !== null) return s;
      const isSeed = s.seed?.version === r.version;
      const counts =
        !isSeed &&
        !s.carried.includes(r.version) &&
        !(r.receipt === true && s.changed);
      return {
        ...s,
        entries: s.entries.filter((_, j) => j !== i),
        settled: counts
          ? e.env.ops.reduce(
              (acc, op) => raise(acc, op.path, op.epoch),
              s.settled,
            )
          : s.settled,
        seed: isSeed ? null : s.seed,
      };
    }
    case 'judged': {
      const i = indexOf(s, r.origin, r.version);
      const e = i < 0 ? undefined : s.entries[i];
      if (!e) return s;
      if (e.env.seed && isConflictVerdict(r.verdict))
        throw new Error(
          `[@mmstack/mesh] cannot fold a judged record of origin ${JSON.stringify(r.origin)} version ${r.version}: a seed is never judged ${JSON.stringify(r.verdict)}`,
        );
      const out: JournalState = {
        ...s,
        entries: s.entries.map((x, j) =>
          j === i ? { ...x, verdict: r.verdict } : x,
        ),
      };
      if (e.verdict !== null || s.seed?.version !== r.version) return out;
      const lostNow = r.verdict === 'seeded' || r.verdict === 'order';
      return {
        ...out,
        seed: null,
        lost: lostNow
          ? {
              version: r.version,
              parked: parkedVersions(s).filter((v) => v !== r.version),
              conflicts: [...s.seed.conflicts],
            }
          : out.lost,
      };
    }
    case 'answered': {
      const i = indexOf(s, r.origin, r.version);
      const v = i < 0 ? null : s.entries[i].verdict;
      if (v === null || !isConflictVerdict(v)) return s;
      return { ...s, entries: s.entries.filter((_, j) => j !== i) };
    }
    case 'reported': {
      const i = indexOf(s, r.origin, r.version);
      const e = i < 0 ? undefined : s.entries[i];
      if (
        !e ||
        e.verdict !== r.verdict ||
        !isUnstoredVerdict(r.verdict) ||
        e.env.seed
      )
        return s;
      return { ...s, entries: s.entries.filter((_, j) => j !== i) };
    }
  }
}

const kept = (e: JournalEntry): boolean =>
  e.verdict === null ||
  isConflictVerdict(e.verdict) ||
  (isUnstoredVerdict(e.verdict) && !e.env.seed);

function compact(s: JournalState): JournalState {
  const entries = s.entries.every(kept) ? s.entries : s.entries.filter(kept);
  const pending = pendingSet({ ...s, entries });
  const refused = new Set(
    entries
      .filter(
        (e) =>
          e.verdict !== null &&
          !e.env.seed &&
          (isConflictVerdict(e.verdict) || isUnstoredVerdict(e.verdict)),
      )
      .map((e) => e.env.version),
  );
  const seed = s.seed && pending.has(s.seed.version) ? s.seed : null;
  return {
    ...s,
    entries,
    carried: s.carried.filter((v) => pending.has(v)),
    seed: seed && {
      ...seed,
      carried: seed.carried.filter((v) => pending.has(v)),
      conflicts: seed.conflicts.filter((v) => refused.has(v)),
    },
    lost: s.lost && {
      ...s.lost,
      parked: s.lost.parked.filter((v) => pending.has(v)),
      conflicts: s.lost.conflicts.filter((v) => refused.has(v)),
    },
  };
}

/**
 * The journal's fold: the state after one more record. Pure: it reads only its arguments and changes neither.
 *
 * Throws an `Error` naming the record for a record that holds an own envelope and cannot be placed: a `write` or
 * `seed` before `born`, of another origin, or with a version the state already holds, and a `seed` while a seed
 * is pending; also for a `judged` that gives a seed a conflict verdict. A second `born`, and a settling record the
 * state cannot place (an `acked` for a write that is not pending, an `answered` for a write not held as a
 * conflict, a `reported` with no matching unstored verdict, a `judged` for a write it does not hold), change
 * nothing.
 */
export function foldJournal(
  state: JournalState,
  record: JournalRecord,
): JournalState {
  return compact(step(state, record));
}

// ---------------------------------------------------------------- readers

/** The pending own envelopes, in the order they were recorded. */
export const pendingEnvelopes = (s: JournalState): OpEnvelope[] =>
  s.entries.filter((e) => e.verdict === null).map((e) => e.env);

/** Whether an own write is pending: recorded, and neither acknowledged nor judged. */
export const isPendingWrite = (
  s: JournalState,
  origin: string,
  version: number,
): boolean => {
  const i = indexOf(s, origin, version);
  return i >= 0 && s.entries[i].verdict === null;
};

/** The versions a pending seed keeps out of the send queue: what it carries and the writes recorded after it. */
export const parkedBySeed = (s: JournalState): number[] => parkedVersions(s);

/** The pending writes a refused seed parked whose fate is not decided yet. */
export const lostParked = (s: JournalState): number[] => {
  const pending = pendingSet(s);
  return (s.lost?.parked ?? []).filter((v) => pending.has(v));
};

/** The pending seed's envelope, what it carries, and its schema version; null when no seed is pending. */
export function pendingSeed(s: JournalState): {
  readonly env: OpEnvelope;
  readonly carried: readonly number[];
  readonly conflicts: readonly number[];
  readonly schema: number;
} | null {
  const seed = s.seed;
  if (!seed) return null;
  const e = s.entries.find((x) => x.env.version === seed.version);
  return e
    ? {
        env: e.env,
        carried: seed.carried,
        conflicts: seed.conflicts,
        schema: seed.schema,
      }
    : null;
}

/** The refused seed whose fate is not decided yet, with the pending writes it parked and the conflicts it carried. */
export const lostSeed = (s: JournalState): JournalLostSeed | null =>
  s.lost && { ...s.lost, parked: lostParked(s) };

/**
 * The pending own envelopes the send queue may take, in the order they were recorded: bound to a generation, and
 * not parked by a pending seed or behind a refused one.
 */
export function sendQueue(s: JournalState): OpEnvelope[] {
  if (s.gen === null) return [];
  const out = new Set([...parkedVersions(s), ...lostParked(s)]);
  return s.entries
    .filter(
      (e) => e.verdict === null && e.bind !== null && !out.has(e.env.version),
    )
    .map((e) => e.env);
}

/** A write the state holds with its verdict. */
export type JournalJudgedWrite = {
  readonly env: OpEnvelope;
  readonly intent: Intent | null;
  readonly verdict: JournalVerdict;
};

/** The held conflicts, in the order the writes were recorded. */
export const heldConflicts = (s: JournalState): JournalJudgedWrite[] =>
  s.entries.flatMap((e) =>
    e.verdict !== null && isConflictVerdict(e.verdict)
      ? [{ env: e.env, intent: e.intent, verdict: e.verdict }]
      : [],
  );

/** The own writes that were not stored and not dismissed, in the order the writes were recorded. */
export const unstoredWrites = (s: JournalState): JournalJudgedWrite[] =>
  s.entries.flatMap((e) =>
    e.verdict !== null && isUnstoredVerdict(e.verdict) && !e.env.seed
      ? [{ env: e.env, intent: e.intent, verdict: e.verdict }]
      : [],
  );

/**
 * The lowest epoch a new own op at a path may take: the highest of what the installed snapshot held of the
 * client's own writes there, the acknowledged own writes that count, and every op there of the pending writes no
 * seed carries; 0 where there is none.
 */
export function floorAt(s: JournalState, path: JournalPath): number {
  const key = pathKey(path);
  const carried = new Set(s.carried);
  let floor = 0;
  for (const x of [...s.evidence, ...s.settled])
    if (x.epoch > floor && pathKey(x.path) === key) floor = x.epoch;
  for (const e of s.entries) {
    if (e.verdict !== null || carried.has(e.env.version)) continue;
    for (const op of e.env.ops)
      if (op.epoch > floor && pathKey(op.path) === key) floor = op.epoch;
  }
  return floor;
}

/** The floor function of a state, in the form an engine takes it. */
export const emissionFloorOf =
  (s: JournalState) =>
  (path: JournalPath): number =>
    floorAt(s, path);

/**
 * What an engine is restored with after a reboot: the pending own envelopes in the order they were recorded (with
 * a pending seed, the seed and the writes recorded after it only), the version high-water and the clock high-water.
 */
export function restoreInput(s: JournalState): {
  readonly envs: readonly OpEnvelope[];
  readonly highWater: number;
  readonly clock: Hlc | undefined;
} {
  const pending = s.entries.filter((e) => e.verdict === null);
  const at = s.seed
    ? pending.findIndex((e) => e.env.version === s.seed?.version)
    : -1;
  return {
    envs: pending.slice(Math.max(at, 0)).map((e) => e.env),
    highWater: s.versionHigh,
    clock: s.clockHigh ?? undefined,
  };
}

// ---------------------------------------------------------------- validators

type Obj = Record<string, unknown>;

// a plain object of any realm: a structured clone can come back from another one
const isObj = (v: unknown): v is Obj => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === null || Object.getPrototypeOf(proto) === null;
};

function hasKeys(
  v: Obj,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  const keys = Object.keys(v);
  return (
    required.every((k) => k in v && v[k] !== undefined) &&
    keys.every(
      (k) =>
        required.includes(k) || (optional.includes(k) && v[k] !== undefined),
    )
  );
}

const isNat = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isVersion = (v: unknown): v is number => isNat(v) && v > 0;
const isEpoch = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0;
const isText = (v: unknown): v is string => typeof v === 'string';
const isId = (v: unknown): v is string => typeof v === 'string' && v !== '';
const isVersions = (v: unknown): v is number[] =>
  Array.isArray(v) && v.every(isVersion);
const isSegment = (v: unknown): boolean => typeof v === 'string' || isNat(v);
const isPath = (v: unknown): v is JournalPath =>
  Array.isArray(v) && v.every(isSegment);
const isVerdict = (v: unknown): v is JournalVerdict =>
  (JOURNAL_VERDICTS as readonly unknown[]).includes(v);
const isHlc = (v: unknown): v is Hlc =>
  isObj(v) &&
  hasKeys(v, ['p', 'l']) &&
  Number.isFinite(v['p']) &&
  Number.isFinite(v['l']);

const isPathEpoch = (v: unknown): v is PathEpoch =>
  isObj(v) &&
  hasKeys(v, ['path', 'epoch']) &&
  isPath(v['path']) &&
  isEpoch(v['epoch']);
const isPathEpochs = (v: unknown): v is PathEpoch[] =>
  Array.isArray(v) && v.every(isPathEpoch);

const isGeneration = (v: unknown): v is JournalGeneration =>
  isObj(v) &&
  hasKeys(v, ['lineage', 'instance', 'index', 'replayBase']) &&
  isText(v['lineage']) &&
  isText(v['instance']) &&
  isNat(v['index']) &&
  isNat(v['replayBase']);

const isBinding = (v: unknown): v is JournalBinding =>
  isObj(v) &&
  hasKeys(v, ['lineage', 'instance', 'index']) &&
  isText(v['lineage']) &&
  isText(v['instance']) &&
  isNat(v['index']);

const isRawOp = (v: unknown): boolean =>
  isObj(v) &&
  (v['kind'] === 'set' || v['kind'] === 'delete') &&
  isPath(v['path']);

const isIntent = (v: unknown): v is Intent =>
  isObj(v) &&
  hasKeys(v, ['raws', 'bump']) &&
  Array.isArray(v['raws']) &&
  v['raws'].every(isRawOp) &&
  typeof v['bump'] === 'boolean';

function isEnvelope(v: unknown, seed: boolean): v is OpEnvelope {
  if (!isObj(v)) return false;
  const env = v as unknown as OpEnvelope;
  return (
    validateEnvelope(env) === null &&
    isNat(v['proto']) &&
    isNat(v['policyVersion']) &&
    env.ops.every((op) => isEpoch(op.epoch)) &&
    (seed ? env.seed === true : !('seed' in v))
  );
}

const isKeyed = (v: Obj): boolean =>
  isId(v['origin']) && isVersion(v['version']);

/** Whether a value is a record this version of the client wrote, read strictly. */
export function isJournalRecord(value: unknown): value is JournalRecord {
  if (!isObj(value)) return false;
  const v = value;
  switch (v['k']) {
    case 'born':
      return hasKeys(v, ['k', 'origin']) && isId(v['origin']);
    case 'write':
      return (
        hasKeys(v, ['k', 'env', 'intent']) &&
        isEnvelope(v['env'], false) &&
        isIntent(v['intent'])
      );
    case 'seed':
      return (
        hasKeys(v, ['k', 'env', 'carried', 'conflicts'], ['schema']) &&
        isEnvelope(v['env'], true) &&
        isVersions(v['carried']) &&
        isVersions(v['conflicts']) &&
        (v['schema'] === undefined || isNat(v['schema']))
      );
    case 'adopted':
      return (
        hasKeys(v, ['k', 'gen'], ['evidence']) &&
        isGeneration(v['gen']) &&
        (v['evidence'] === undefined || isPathEpochs(v['evidence']))
      );
    case 'acked':
      return (
        hasKeys(v, ['k', 'origin', 'version'], ['receipt']) &&
        isKeyed(v) &&
        (v['receipt'] === undefined || v['receipt'] === true)
      );
    case 'judged':
    case 'reported':
      return (
        hasKeys(v, ['k', 'origin', 'version', 'verdict']) &&
        isKeyed(v) &&
        isVerdict(v['verdict'])
      );
    case 'answered':
      return (
        hasKeys(v, ['k', 'origin', 'version', 'how', 'replacement']) &&
        isKeyed(v) &&
        ((v['how'] === 'discard' && v['replacement'] === null) ||
          (v['how'] === 'reauthor' && isVersion(v['replacement'])))
      );
    default:
      return false;
  }
}

const isEntry = (v: unknown): v is JournalEntry => {
  if (!isObj(v) || !hasKeys(v, ['env', 'intent', 'bind', 'verdict'], [])) {
    return false;
  }
  const seed = isObj(v['env']) && v['env']['seed'] === true;
  return (
    isEnvelope(v['env'], seed) &&
    (seed ? v['intent'] === null : isIntent(v['intent'])) &&
    (v['bind'] === null || isBinding(v['bind'])) &&
    (v['verdict'] === null || isVerdict(v['verdict']))
  );
};

const STATE_KEYS = [
  'origin',
  'versionHigh',
  'clockHigh',
  'gen',
  'changed',
  'evidence',
  'settled',
  'entries',
  'carried',
  'seed',
  'lost',
];

/** Whether a value is a state this version of the client folded, read strictly. */
export function isJournalState(value: unknown): value is JournalState {
  if (!isObj(value)) return false;
  const v = value;
  if (!hasKeys(v, STATE_KEYS)) return false;
  const seed = v['seed'];
  const lost = v['lost'];
  return (
    (v['origin'] === null || isId(v['origin'])) &&
    isNat(v['versionHigh']) &&
    (v['clockHigh'] === null || isHlc(v['clockHigh'])) &&
    (v['gen'] === null || isGeneration(v['gen'])) &&
    typeof v['changed'] === 'boolean' &&
    isPathEpochs(v['evidence']) &&
    isPathEpochs(v['settled']) &&
    Array.isArray(v['entries']) &&
    v['entries'].every(isEntry) &&
    isVersions(v['carried']) &&
    (seed === null ||
      (isObj(seed) &&
        hasKeys(seed, ['version', 'carried', 'conflicts', 'schema']) &&
        isVersion(seed['version']) &&
        isVersions(seed['carried']) &&
        isVersions(seed['conflicts']) &&
        isNat(seed['schema']))) &&
    (lost === null ||
      (isObj(lost) &&
        hasKeys(lost, ['version', 'parked', 'conflicts']) &&
        isVersion(lost['version']) &&
        isVersions(lost['parked']) &&
        isVersions(lost['conflicts'])))
  );
}
