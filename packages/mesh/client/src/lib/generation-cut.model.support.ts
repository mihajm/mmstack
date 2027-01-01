// the oracles, the world, the generator and the sweep of generation-cut.model.spec.ts, shared with its nightly half

import {
  admits as relayAdmits,
  createRanges,
  createRegisterStore,
  MESH_PROTO_VERSION,
  type Dot,
  type Hlc,
  type Key,
  type OpEnvelope,
  type RegisterCheckpoint,
  type StoreOp,
  type SyncOp,
  type SyncSibling,
  validateEnvelope,
} from '@mmstack/mesh-protocol';
import {
  compareSiblings,
  createConvergingApply,
  positional,
  preserve,
  type FoldFn,
  type MergeFn,
} from '@mmstack/primitives/core';
import { expect } from 'vitest';
import {
  admitLocal,
  readyValue as clientReadyValue,
  trimByReceipts,
  uncoveredCites,
  welcomeVerdict,
} from './generation';

// ─── D5′ + D-f COVERS ORACLE (written from the prose of the rule first) ──────────
//
// D5′: every cite of a replayed envelope must be COVERED by the installed state, else the
// whole envelope is a CONFLICT. D-f: a cited dot (o, h) with h ≤ preCutMax[o] (the highest
// stamp the room held from o before the cut) is PRE-CUT and is covered iff the FROZEN SEED EXTENT
// (per path, per origin, the highest retained stamp) reaches it — nothing else answers for it. A
// dot above preCutMax[o] is NEW-GENERATION: covered iff the generation's own registers (siblings
// and supersession marks of every envelope of the generation the replica holds) reach it. The
// oracle builds everything from plain data — its own path keys (`String(segment)`, the store's
// identity), its own stamp order, its own preCutMax — and never collects anything.

export type OStamp = { readonly p: number; readonly l: number };
export type OCite = { readonly origin: string; readonly hlc: OStamp };
export type OEnv = {
  readonly origin: string;
  readonly hlc: OStamp;
  readonly ops: readonly {
    readonly path: readonly (string | number)[];
    readonly cites?: readonly OCite[];
  }[];
};
export const oGe = (a: OStamp, b: OStamp): boolean =>
  a.p > b.p || (a.p === b.p && a.l >= b.l);
/** The store keys a register by `String(segment)` joined: the oracle uses the same identity. */
export const oPathKey = (path: readonly (string | number)[]): string =>
  JSON.stringify(path.map(String));

export type OMarks = Map<
  string,
  { sib: Map<string, OStamp>; mark: Map<string, OStamp> }
>;
export type OState = {
  readonly extent: Map<string, Map<string, OStamp>>;
  readonly preCutMax: ReadonlyMap<string, OStamp>;
  /** Per origin, the lowest stamp admitted since the cut. */
  readonly first: ReadonlyMap<string, OStamp>;
  readonly gen: OMarks;
};
export const oRaise = (m: Map<string, OStamp>, o: string, h: OStamp): void => {
  const cur = m.get(o);
  if (!cur || !oGe(cur, h)) m.set(o, { p: h.p, l: h.l });
};
export const oReg = (s: OMarks, path: readonly (string | number)[]) => {
  const k = oPathKey(path);
  let r = s.get(k);
  if (!r) s.set(k, (r = { sib: new Map(), mark: new Map() }));
  return r;
};

export type OSeed = readonly {
  readonly path: readonly (string | number)[];
  readonly siblings: readonly OCite[];
}[];

/** The frozen extent of a seed: per path, per origin, the highest retained stamp. */
export function oExtent(seed: OSeed): Map<string, Map<string, OStamp>> {
  const ext = new Map<string, Map<string, OStamp>>();
  for (const r of seed) {
    const k = oPathKey(r.path);
    let m = ext.get(k);
    if (!m) ext.set(k, (m = new Map()));
    for (const sib of r.siblings) oRaise(m, sib.origin, sib.hlc);
  }
  return ext;
}

/** The oracle's own preCutMax: the highest stamp per origin over every dot the room held before the cut. */
export function oPreCutMax(heldBefore: readonly OCite[]): Map<string, OStamp> {
  const m = new Map<string, OStamp>();
  for (const d of heldBefore) oRaise(m, d.origin, d.hlc);
  return m;
}

export function oView(
  seed: OSeed,
  preCutMax: ReadonlyMap<string, OStamp>,
  envs: readonly OEnv[],
): OState {
  const gen: OMarks = new Map();
  const first = new Map<string, OStamp>();
  for (const e of envs) {
    const low = first.get(e.origin);
    if (!low || !oGe(e.hlc, low)) first.set(e.origin, e.hlc);
    for (const op of e.ops) {
      const r = oReg(gen, op.path);
      oRaise(r.sib, e.origin, e.hlc);
      for (const c of op.cites ?? []) {
        if (c.origin === e.origin && c.hlc.p === e.hlc.p && c.hlc.l === e.hlc.l)
          continue;
        oRaise(r.mark, c.origin, c.hlc);
      }
    }
  }
  return { extent: oExtent(seed), preCutMax, first, gen };
}

export const oCovered = (
  s: OState,
  path: readonly (string | number)[],
  c: OCite,
): boolean => {
  const k = oPathKey(path);
  const ext = s.extent.get(k)?.get(c.origin);
  const pre = s.preCutMax.get(c.origin);
  if (pre && oGe(pre, c.hlc)) return !!ext && oGe(ext, c.hlc); // PRE-CUT: the seed is the only witness
  const first = s.first.get(c.origin);
  if (first && !oGe(c.hlc, first)) return !!ext && oGe(ext, c.hlc); // never admitted since the cut, whatever its origin wrote later
  const r = s.gen.get(k);
  if (!r) return false;
  const sib = r.sib.get(c.origin);
  const mark = r.mark.get(c.origin);
  return (!!sib && oGe(sib, c.hlc)) || (!!mark && oGe(mark, c.hlc));
};

export type OVerdict = 'apply' | 'conflict';
/** Per cite: the uncovered cites of an envelope (its own dot is not a cite: the born-dead guard). */
export function oUncovered(s: OState, env: OEnv): OCite[] {
  const out: OCite[] = [];
  for (const op of env.ops) {
    for (const c of op.cites ?? []) {
      if (
        c.origin === env.origin &&
        c.hlc.p === env.hlc.p &&
        c.hlc.l === env.hlc.l
      )
        continue;
      if (!oCovered(s, op.path, c)) out.push(c);
    }
  }
  return out;
}
export const oracleDecide = (s: OState, env: OEnv): OVerdict =>
  oUncovered(s, env).length ? 'conflict' : 'apply';

// ─── harness primitives ──────────────────────────────────────────────────────

export type Fold = ReturnType<typeof createConvergingApply>;
export type Store = ReturnType<typeof createRegisterStore>;

export const compareHlc = (a: Hlc, b: Hlc): number =>
  a.p !== b.p ? a.p - b.p : a.l - b.l;
export const pathKey = (path: readonly Key[]): string =>
  path.map(String).join('\u001f');
export const isPrefix = (a: readonly Key[], b: readonly Key[]): boolean =>
  a.length < b.length && a.every((s, i) => String(s) === String(b[i]));

export const mulberry32 = (seed: number): (() => number) => {
  let a = (seed + 0x9e3779b9) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

export const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null;
/**
 * PRESENCE-PRESERVING canonical form: a present `undefined` is not an absent key,
 * an array hole is not an `undefined` slot, key order is ignored. JSON hides both distinctions.
 */
export const pcanon = (x: unknown): string => {
  if (x === undefined) return 'U';
  if (x === null) return 'N';
  if (typeof x !== 'object') return JSON.stringify(x);
  if (Array.isArray(x)) {
    const parts: string[] = [];
    for (let i = 0; i < x.length; i++) parts.push(i in x ? pcanon(x[i]) : 'H');
    return `[${parts.join(',')}]`;
  }
  const o = x as Record<string, unknown>;
  return `{${Object.keys(o)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${pcanon(o[k])}`)
    .join(',')}}`;
};

export const lookup = (
  tree: unknown,
  path: readonly Key[],
): { found: boolean; value: unknown } => {
  let cur = tree;
  for (const seg of path) {
    if (!isObj(cur) || !Object.hasOwn(cur, String(seg)))
      return { found: false, value: undefined };
    cur = cur[String(seg)];
  }
  return { found: true, value: cur };
};

/** ['k'] and ['b', 'x'] are absent from the document: tombstones there mask nothing (droppable). */
export const PATHS: readonly (readonly Key[])[] = [
  ['k'],
  ['b', 'x'],
  ['a'],
  ['b'],
  ['b', 'c'],
  ['d'],
  ['d', 'e'],
  ['d', 'e', 'f'],
];
/**
 * r9: the ARRAY-valued paths (scalars, records, nested arrays), absent from the migration document
 * until written; INDEX-mode runs also write below them (`['m', i, 'x']`, `['n', i, j]`, …).
 */
export const ARRAY_PATHS: readonly (readonly Key[])[] = [['l'], ['m'], ['n']];
/** The room's migration document: the genesis root register's value. */
export const INITIAL = { a: 0, b: { c: 0 }, d: { e: { f: 0 } } };
export const rootSibling = (
  origin: string,
  hlc: Hlc,
  value: unknown,
): SyncSibling => ({
  kind: 'set',
  origin,
  writer: 'system',
  hlc,
  epoch: 0,
  value,
});

// ─── fold configurations (T1 SCOPE: selecting = theorem, synthesizing = declared residual) ─

export type FoldCfg =
  | 'default'
  | 'custom'
  | 'preserve'
  | 'synth'
  | 'positional'
  | 'ancestor';
/** SELECTING folds: the output at a path is one live sibling's kind + value, or abstention. */
export const SELECTING_CFGS: readonly FoldCfg[] = ['default', 'custom'];
/** SYNTHESIZING folds (the declared T1 residual): `preserve` markers; a clear turned into a delete. */
export const RESIDUAL_CFGS: readonly FoldCfg[] = ['preserve', 'synth'];
export const FOLD_CFGS: readonly FoldCfg[] = [
  ...SELECTING_CFGS,
  ...RESIDUAL_CFGS,
];
/**
 * A custom per-path fold selecting the LOWEST sibling of the top epoch (epoch outermost, as the
 * FoldFn contract requires) — a SELECTING fold, the one the A2 counterexample needs. Depth 1.
 */
export const loserFold: FoldFn = (siblings) => {
  const top = Math.max(...siblings.map((s) => s.epoch));
  const pick = siblings
    .filter((s) => s.epoch === top)
    .reduce((m, s) => (compareSiblings(s, m) < 0 ? s : m));
  return pick.kind === 'set'
    ? { kind: 'set', value: pick.value }
    : { kind: pick.kind };
};
/**
 * A custom SYNTHESIZING fold (re-audit counterexample 3): pure and epoch-respecting, it
 * turns a LONE clear into a delete (a kind no live sibling has); otherwise the default winner.
 */
export const clearToDeleteFold: FoldFn = (siblings) => {
  if (siblings.length === 1 && siblings[0].kind === 'clear')
    return { kind: 'delete' };
  const top = siblings.reduce((m, s) => (compareSiblings(s, m) > 0 ? s : m));
  return top.kind === 'set'
    ? { kind: 'set', value: top.value }
    : { kind: top.kind };
};
export const DEPTHS = [['*'], ['*', '*'], ['*', '*', '*']];
/**
 * n44 (r9): a NON-path-closed array merge — the merged side's ancestor `prev` (the re-audit merge
 * = ancestor, restricted to arrays): it can hold an index or key neither live side holds.
 */
export const ancestorMerge: MergeFn = (ancestor, mine) =>
  Array.isArray(ancestor) && Array.isArray(mine) ? ancestor : mine;
export const cfgOpts = (cfg: FoldCfg) =>
  cfg === 'positional' || cfg === 'ancestor'
    ? {
        // r9: the REAL `positional` merge on every path (the real fold builds `mergeFold(positional)`)
        policies: [[], ...DEPTHS].map((path) => ({
          path,
          merge: cfg === 'positional' ? positional : ancestorMerge,
        })),
      }
    : cfg === 'preserve'
      ? { policies: [[], ...DEPTHS].map((path) => ({ path, merge: preserve })) }
      : cfg === 'custom'
        ? { folds: [{ path: ['*'], fold: loserFold }] }
        : cfg === 'synth'
          ? { folds: DEPTHS.map((path) => ({ path, fold: clearToDeleteFold })) }
          : {};
export const foldOf = (cfg: FoldCfg, origin?: string): Fold =>
  createConvergingApply({ origin, ...cfgOpts(cfg) });
export const materializeRegs = (
  regs: readonly RegisterCheckpoint[],
  cfg: FoldCfg = 'default',
): unknown => {
  const f = foldOf(cfg);
  f.load(regs);
  return f.materialize();
};

// ─── STRUCTURAL T1 ORACLE (D-a′) ────────────────────────────
//
// D-a′: the seed preserves every live sibling of every kept register
// with FULL identity (kind, value, writer, epoch, prev, dot); a register is DROPPABLE iff set-free ∧
// at most ONE live non-clear sibling (two concurrent tombstones are a fold-visible fact) ∧ no
// live-set descendant ∧ — only when it holds a live DELETE (a clear masks nothing) — no live
// `set` sibling at any proper ancestor whose value contains the path. Every other register is kept.
// The oracle reads plain records with its own liveness and containment.

export const oLive = (r: RegisterCheckpoint): SyncSibling[] =>
  r.siblings.filter((s) => {
    const m = r.water[s.origin];
    return !m || s.hlc.p > m.p || (s.hlc.p === m.p && s.hlc.l > m.l);
  });
export const oContains = (value: unknown, rel: readonly Key[]): boolean => {
  let cur = value;
  for (const seg of rel) {
    if (
      typeof cur !== 'object' ||
      cur === null ||
      !Object.hasOwn(cur, String(seg))
    )
      return false;
    cur = (cur as Record<string, unknown>)[String(seg)];
  }
  return true;
};
export const oSegs = (p: readonly Key[]): string[] => p.map(String);
export const oUnder = (a: readonly Key[], b: readonly Key[]): boolean =>
  a.length < b.length && oSegs(a).every((s, i) => s === String(b[i]));

export type OKept = Map<
  string,
  { path: readonly Key[]; live: SyncSibling[]; baseline: number }
>;
/** The registers D-a′ KEEPS in a source (by the oracle's own path key); every other one is droppable. */
export function oKept(src: readonly RegisterCheckpoint[]): OKept {
  const regs: OKept = new Map();
  for (const r of src) {
    const k = oPathKey(r.path);
    if (regs.has(k)) continue;
    regs.set(k, {
      path: r.path,
      live: oLive(r),
      baseline: Math.max(r.epoch ?? 0, ...r.siblings.map((s) => s.epoch)),
    });
  }
  const all = [...regs.values()];
  const hasSet = (x: { live: SyncSibling[] }) =>
    x.live.some((s) => s.kind === 'set');
  const kept: OKept = new Map();
  for (const [k, x] of regs) {
    if (!x.live.length) continue;
    const deeper = all.some((d) => oUnder(x.path, d.path) && hasSet(d));
    const masks =
      x.live.some((s) => s.kind === 'delete') &&
      all.some(
        (a) =>
          oUnder(a.path, x.path) &&
          a.live.some(
            (s) =>
              s.kind === 'set' &&
              oContains(s.value, x.path.slice(a.path.length)),
          ),
      );
    const multi = x.live.filter((s) => s.kind !== 'clear').length >= 2;
    if (hasSet(x) || deeper || masks || multi) kept.set(k, x);
  }
  return kept;
}

/** The structural T1 verdict: an empty list, or every way the seed departs from D-a′. */
export function oStructural(
  src: readonly RegisterCheckpoint[],
  seed: readonly RegisterCheckpoint[],
): string[] {
  const out: string[] = [];
  const kept = oKept(src);
  const got = new Map(seed.map((r) => [oPathKey(r.path), r]));
  for (const [k, x] of kept) {
    const r = got.get(k);
    if (!r) {
      out.push(`${x.path.join('.')} must be kept`);
      continue;
    }
    if (Object.keys(r.water).length)
      out.push(`${x.path.join('.')} keeps marks`);
    const want = x.live.map(pcanon).sort();
    const have = r.siblings.map(pcanon).sort();
    if (JSON.stringify(want) !== JSON.stringify(have))
      out.push(`${x.path.join('.')} siblings ${have} vs live ${want}`);
    const eff = Math.max(r.epoch ?? 0, ...r.siblings.map((s) => s.epoch));
    if (eff !== x.baseline)
      out.push(`${x.path.join('.')} baseline ${eff} vs ${x.baseline}`);
  }
  for (const k of got.keys())
    if (!kept.has(k)) out.push(`${k} kept but droppable`);
  return out;
}

// ─── POSITIONAL ARRAYS: the PATH-CLOSURE oracle over the REAL fold (r9) ────
//
// r9: PROVE positional array merge T1-safe and admit it into the
// domain. The argument: positional merge is PATH-CLOSED — every key/index its output holds at a
// register is held by some LIVE `set` sibling value at that register (slot by slot it takes `mine`,
// `theirs`, or a record merge over the keys of `mine` ∪ `theirs`; the ancestor `prev` only DECIDES,
// it never contributes a key) — so a register D-a′ drops (set-free; a live delete only where no live
// `set` value at a proper ancestor contains its path) is never inside a positional output, and
// dropping it cannot change the materialization. The FOLD is the real one: `positional` from
// primitives, folded by the real `createConvergingApply` (`mergeFold` is not exported, so an
// explicit `{ merge: positional }` policy reaches it; the no-policy default reaches `noPolicyFold`,
// the downstream application's configuration). The verifier owns only the path enumeration and the comparisons:
//   L1 PATH-CLOSED: own-key paths of the fold output ⊆ ∪ own-key paths of the live `set` values.
//   L2 PROTECTION: no register D-a′ drops with a live delete lies inside any ancestor's fold output.
// Both are checked at every reaper/consensus cut (class `positional-closure`); the theorem they
// carry, `T1-positional` (materialization under the positional fold identical across the cut), is
// asserted beside them.

/** Every own-key path of a value (array indices as their string keys; a hole is not an own key). */
export const oPaths = (
  v: unknown,
  at = '',
  out = new Set<string>(),
): Set<string> => {
  if (typeof v !== 'object' || v === null) return out;
  for (const k of Object.keys(v)) {
    const p = `${at}\u001f${k}`;
    out.add(p);
    oPaths((v as Record<string, unknown>)[k], p, out);
  }
  return out;
};
export type PosMode = 'policy' | 'default' | 'ancestor';
/**
 * The REAL fold's output at one register: its siblings and marks loaded at the ROOT of a fresh fold
 * (positional and `noPolicyFold` read no path), materialized. `undefined` unless the fold sets.
 */
export function oFoldAt(
  r: RegisterCheckpoint,
  mode: PosMode,
): { value: unknown } | undefined {
  const f = createConvergingApply(
    mode === 'default'
      ? {}
      : {
          policies: [
            { path: [], merge: mode === 'policy' ? positional : ancestorMerge },
          ],
        },
  );
  f.load([{ path: [], siblings: r.siblings, water: r.water }]);
  const live = f.liveAt([]);
  if (!live.some((s) => s.kind === 'set')) return undefined;
  const top = live.reduce((m, s) => (compareSiblings(s, m) > 0 ? s : m));
  return top.kind === 'set' ? { value: f.materialize() } : undefined;
}
/** Whether a cut source holds a register strictly below an array (an INDEX-mode register). */
export function oIndexMode(src: readonly RegisterCheckpoint[]): boolean {
  for (const r of src) {
    if (!r.siblings.length) continue;
    for (const a of src) {
      if (!oUnder(a.path, r.path)) continue;
      for (const s of oLive(a)) {
        if (s.kind !== 'set') continue;
        let cur = s.value;
        for (const seg of r.path.slice(a.path.length)) {
          if (Array.isArray(cur)) return true;
          if (
            typeof cur !== 'object' ||
            cur === null ||
            !Object.hasOwn(cur, String(seg))
          )
            break;
          cur = (cur as Record<string, unknown>)[String(seg)];
        }
      }
    }
  }
  return false;
}
export type PosVerdict = {
  violations: string[];
  folds: number;
  synth: number;
  arrays: number;
};
/** L1 + L2 over a cut source, per fold mode; `synth` counts outputs no single live sibling holds. */
export function oPositional(
  src: readonly RegisterCheckpoint[],
  mode: PosMode,
): PosVerdict {
  const v: PosVerdict = { violations: [], folds: 0, synth: 0, arrays: 0 };
  const out = new Map<string, { path: readonly Key[]; value: unknown }>();
  for (const r of src) {
    const sets = oLive(r).filter((s) => s.kind === 'set');
    if (!sets.length) continue;
    const got = oFoldAt(r, mode);
    if (!got) continue;
    out.set(oPathKey(r.path), { path: r.path, value: got.value });
    if (!sets.some((s) => Array.isArray(s.value))) continue;
    v.arrays += 1;
    if (sets.length < 2) continue;
    v.folds += 1;
    if (!sets.some((s) => pcanon(s.value) === pcanon(got.value))) v.synth += 1;
    const held = new Set<string>();
    for (const s of sets) for (const p of oPaths(s.value)) held.add(p);
    for (const p of oPaths(got.value))
      if (!held.has(p))
        v.violations.push(
          `L1 ${r.path.join('.') || '<root>'}: the ${mode} fold output holds ${p.split('\u001f').slice(1).join('.')}, no live sibling does`,
        );
  }
  const kept = oKept(src);
  for (const d of src) {
    if (
      kept.has(oPathKey(d.path)) ||
      !oLive(d).some((s) => s.kind === 'delete')
    )
      continue;
    for (const a of out.values())
      if (
        oUnder(a.path, d.path) &&
        oContains(a.value, d.path.slice(a.path.length))
      )
        v.violations.push(
          `L2 dropped delete at ${d.path.join('.')} lies inside the ${mode} fold output at ${a.path.join('.') || '<root>'}`,
        );
  }
  return v;
}

// ─── T3 ACKNOWLEDGED-EFFECT LEDGER ────────────
//
// Per acknowledged envelope, per op, record (path, dot, kind, value, cites). After every
// cut and every recovery (and every step) each record must be (i) RETAINED as a sibling at its path
// with that full identity, or (ii) SUPERSEDED by a later acknowledged op the ledger saw CITING it at
// that path (a cite of (o, h′) with h′ ≥ h: the per-origin watermark the oracle uses everywhere), or
// (iii) DROPPED by a cut as droppable per the structural oracle (`oKept`). Two readings of the
// register's own retention rules complete it: (iv) one sibling per origin per path — a later
// acknowledged op of the SAME origin at the path with a higher stamp REPLACES it (an origin sees
// its own writes); (v) a minted seed (migration / rollback) discharges everything (declared loss).
// An envelope's dot holds one sibling per path (the wire forbids duplicate paths, class `wire`).
// The ledger adds EXPECTED LIVENESS: an undischarged record's present sibling must be live unless a
// current-generation mark requires its suppression, and a cut never discharges a hidden record.
// It adds RETENTION BEFORE DISCHARGE: a cut never discharges a record whose sibling is absent or
// altered in the cut source (retention is checked over the source before `lCut`, not only after).
// The ledger reads plain records and the store's CHECKPOINT; it never asks `covers` or `maxEpoch`.

export type LRec = {
  readonly what: string;
  readonly key: string;
  readonly origin: string;
  readonly hlc: OStamp;
  /** The sibling identity the op must have become (the register keeps `prev` on a set only, and `st` where the op has one). */
  readonly sib: string;
  done?: 'superseded' | 'replaced' | 'dropped' | 'reset';
};
export type Ledger = {
  readonly recs: LRec[];
  readonly byKey: Map<string, LRec[]>;
  /**
   * Per path, per origin, the highest stamp an acknowledged op of THIS generation CITED (a cite may
   * precede the op it cites). Each is also an expected SUPPRESSION effect.
   */
  readonly marks: Map<string, Map<string, OStamp>>;
  /**
   * The cites acknowledged in EARLIER generations since the last minted seed. D4′ drops every
   * watermark at a cut, so they are not asserted as watermarks; a dot they cite must still
   * never come back LIVE in a later generation (class `T3-resurrect`).
   */
  readonly oldMarks: Map<string, Map<string, OStamp>>;
};
export const newLedger = (): Ledger => ({
  recs: [],
  byKey: new Map(),
  marks: new Map(),
  oldMarks: new Map(),
});
export const lGt = (a: OStamp, b: OStamp): boolean => oGe(a, b) && !oGe(b, a);

/** An envelope was acknowledged (admitted): record its ops, discharge what they cite or replace. */
export function lAck(l: Ledger, env: OpEnvelope): void {
  const seen = new Set<string>();
  for (const op of env.ops) {
    const key = oPathKey(op.path);
    if (seen.has(key)) continue;
    seen.add(key);
    let at = l.byKey.get(key);
    if (!at) l.byKey.set(key, (at = []));
    let marks = l.marks.get(key);
    if (!marks) l.marks.set(key, (marks = new Map()));
    const sop = op as SyncOp;
    for (const c of sop.cites ?? []) {
      if (c.origin === env.origin && oGe(c.hlc, env.hlc) && oGe(env.hlc, c.hlc))
        continue;
      oRaise(marks, c.origin, c.hlc);
      for (const r of at)
        if (!r.done && r.origin === c.origin && oGe(c.hlc, r.hlc))
          r.done = 'superseded';
    }
    const rec: LRec = {
      what: `${env.instance}:${env.origin}#${env.version}@${key}`,
      key,
      origin: env.origin,
      hlc: env.hlc,
      sib: pcanon({
        kind: op.kind,
        writer: env.writer,
        origin: env.origin,
        hlc: env.hlc,
        epoch: sop.epoch ?? 0,
        ...(op.kind === 'set' ? { value: op.next } : {}),
        ...(op.kind === 'set' && Object.hasOwn(op, 'prev')
          ? { prev: op.prev }
          : {}),
        ...(sop.st ? { st: sop.st } : {}),
      }),
    };
    const cited = marks.get(env.origin);
    if (cited && oGe(cited, env.hlc)) rec.done = 'superseded'; // cited before it was acknowledged
    for (const r of at) {
      if (r.origin !== env.origin) continue;
      if (!r.done && lGt(env.hlc, r.hlc)) r.done = 'replaced';
      else if (lGt(r.hlc, env.hlc)) rec.done = 'replaced';
    }
    at.push(rec);
    l.recs.push(rec);
  }
}

/**
 * EXPECTED LIVENESS: every undischarged record whose sibling is
 * PRESENT with full identity (`lMissing`'s job otherwise) must be LIVE by the oracle's own `oLive`,
 * unless a mark of the CURRENT generation requires its suppression (`marks[path][origin]` ≥ its
 * stamp). Present-but-hidden without a justifying mark = an acknowledged effect silently masked (an
 * unjustified watermark: the Q3 pin). Under `lAck` a mark at or above a record's stamp also
 * discharges it as `superseded`, so for an undischarged record the mark clause is a guard that
 * never fires in the driver (counted); it is kept as the rule.
 */
export function lHiddenRecs(
  l: Ledger,
  regs: readonly RegisterCheckpoint[],
): { rec: LRec; why: string; justified: boolean }[] {
  const byKey = new Map<string, RegisterCheckpoint>();
  for (const r of regs)
    if (!byKey.has(oPathKey(r.path))) byKey.set(oPathKey(r.path), r);
  const out: { rec: LRec; why: string; justified: boolean }[] = [];
  for (const rec of l.recs) {
    if (rec.done) continue;
    const r = byKey.get(rec.key);
    const s = r?.siblings.find((x) => x.origin === rec.origin);
    if (!r || !s || pcanon(s) !== rec.sib) continue; // absent or altered: `lMissing` names it
    if (oLive(r).includes(s)) continue;
    const m = l.marks.get(rec.key)?.get(rec.origin);
    const w = r.water[rec.origin];
    out.push({
      rec,
      why: `${rec.what}: acked effect hidden under water ${rec.origin}@${w?.p}.${w?.l}, no acked cite requires it`,
      justified: !!m && oGe(m, rec.hlc),
    });
  }
  return out;
}
export function lHidden(
  l: Ledger,
  regs: readonly RegisterCheckpoint[],
): string[] {
  return lHiddenRecs(l, regs)
    .filter((x) => !x.justified)
    .map((x) => x.why);
}

/**
 * A cut: a minted seed discharges everything; a reaper seed discharges what D-a′ drops — but never a
 * record whose sibling is HIDDEN in the cut source without a justifying mark (corruption is
 * not a structural discharge) nor one whose sibling is ABSENT or ALTERED in the source (a
 * register lost after the last check is not droppable, it is lost); each such record is returned
 * (class `ledger-discharge`) and stays undischarged. `unchecked` = the r7 ledger (the demonstration of the gaps in the Q3 pin and the retention pin). The
 * generation's cites stop being watermark obligations (D4′ drops every watermark) and move to
 * `oldMarks` (a minted seed clears them: nothing of the old history can be cited or come back).
 */
export function lCut(
  l: Ledger,
  src: readonly RegisterCheckpoint[],
  minted: boolean,
  unchecked = false,
): string[] {
  const kept = minted ? new Map() : oKept(src);
  const unfit = new Map<LRec, string>();
  if (!minted && !unchecked) {
    for (const x of lMissingRecs(l, src)) unfit.set(x.rec, x.why); // retention
    for (const x of lHiddenRecs(l, src))
      if (!x.justified) unfit.set(x.rec, x.why); // hidden
  }
  const refused: string[] = [];
  for (const r of l.recs) {
    if (r.done || kept.has(r.key)) continue;
    const why = unfit.get(r);
    if (why) refused.push(`not discharged as dropped: ${why}`);
    else r.done = minted ? 'reset' : 'dropped';
  }
  if (minted) l.oldMarks.clear();
  else
    for (const [k, m] of l.marks) {
      let old = l.oldMarks.get(k);
      if (!old) l.oldMarks.set(k, (old = new Map()));
      for (const [o, h] of m) oRaise(old, o, h);
    }
  l.marks.clear();
  return refused;
}

/**
 * SUPPRESSION: every acknowledged cite (o, h) at p suppresses o's siblings at
 * p up to h — none of them may be LIVE by the verifier's OWN liveness over the checkpoint (`oLive`:
 * above its origin's watermark). Present-and-marked or gone both pass; the store's `covers` is never
 * asked. `skip` excludes origins outside A1 (the ghost writes stale stamps on purpose).
 */
export function lSuppress(
  marks: ReadonlyMap<string, ReadonlyMap<string, OStamp>>,
  regs: readonly RegisterCheckpoint[],
  skip: (origin: string) => boolean = () => false,
): string[] {
  const out: string[] = [];
  for (const r of regs) {
    const m = marks.get(oPathKey(r.path));
    if (!m) continue;
    for (const s of oLive(r)) {
      const h = m.get(s.origin);
      if (h && oGe(h, s.hlc) && !skip(s.origin))
        out.push(
          `${oPathKey(r.path)}: ${s.origin}@${s.hlc.p}.${s.hlc.l} live though an acked op cited ${s.origin} up to ${h.p}.${h.l}`,
        );
    }
  }
  return out;
}

/** Every undischarged record is retained, with full identity, in the store's checkpoint. */
export function lMissing(
  l: Ledger,
  regs: readonly RegisterCheckpoint[],
): string[] {
  return lMissingRecs(l, regs).map((x) => x.why);
}
export function lMissingRecs(
  l: Ledger,
  regs: readonly RegisterCheckpoint[],
): { rec: LRec; why: string }[] {
  const held = new Map<string, Map<string, string>>();
  for (const r of regs) {
    const k = oPathKey(r.path);
    let m = held.get(k);
    if (!m) held.set(k, (m = new Map()));
    for (const s of r.siblings) m.set(s.origin, pcanon(s));
  }
  const out: { rec: LRec; why: string }[] = [];
  for (const r of l.recs) {
    if (r.done) continue;
    const got = held.get(r.key)?.get(r.origin);
    if (got !== r.sib)
      out.push({
        rec: r,
        why: `${r.what}: ${got === undefined ? 'absent' : `holds ${got}`}`,
      });
  }
  return out;
}

// ─── the cut's seeds (impl-shaped: the REAL store's register API, no fold) ───

/** Seed-rule neuters. */
export type SeedRule = {
  /** n5′: keep covered siblings too (watermarks still dropped). */
  readonly keepCovered?: boolean;
  /** n6′: drop set-free registers even over a live-set descendant. */
  readonly noDescendantRule?: boolean;
  /** n12: drop effect-bearing tombstones too (r2's literal D4′). */
  readonly dropEffectTombstones?: boolean;
  /** n12′: r3's WINNER-BASED effect test — the default fold's materialization decides (killed by D-a). */
  readonly materializerKeep?: boolean;
  /** n16: the seed does not carry the retained registers' epoch baselines. */
  readonly noSeedBaselines?: boolean;
  /** n28: r4's literal D-a — drop a set-free register even with ≥ 2 live non-clear siblings. */
  readonly dropMultiLive?: boolean;
  /** n29: r4's literal D-a — the containment clause keeps a CLEAR-only register too. */
  readonly clearMasks?: boolean;
};

export const SEED_NEUTERS = [
  'keepCovered',
  'noDescendantRule',
  'dropEffectTombstones',
  'materializerKeep',
  'noSeedBaselines',
  'dropMultiLive',
  'clearMasks',
] as const satisfies readonly (keyof SeedRule)[];

export type LiveReg = {
  readonly path: readonly Key[];
  readonly live: readonly SyncSibling[];
};
/**
 * The D-a′ keep rule over live registers (impl-shaped; one rule for the seed builder AND the D11
 * count). Kept iff it holds a live `set`, or a live `set` below it, or ≥ 2 live non-clear siblings,
 * or a live DELETE whose path a live `set` value at a proper ancestor contains. No fold, no winner.
 */
export function keepRule(
  all: readonly LiveReg[],
  rule: SeedRule = {},
): (x: LiveReg) => boolean {
  const hasSet = (x: LiveReg) => x.live.some((s) => s.kind === 'set');
  const deeper = (x: LiveReg) =>
    all.some((d) => isPrefix(x.path, d.path) && hasSet(d));
  const masks = (x: LiveReg) =>
    all.some(
      (a) =>
        isPrefix(a.path, x.path) &&
        a.live.some(
          (s) =>
            s.kind === 'set' &&
            lookup(s.value, x.path.slice(a.path.length)).found,
        ),
    );
  const multi = (x: LiveReg) =>
    x.live.filter((s) => s.kind !== 'clear').length >= 2;
  return (x) =>
    !!x.live.length &&
    (hasSet(x) ||
      (!rule.noDescendantRule && deeper(x)) ||
      (!rule.dropEffectTombstones &&
        !rule.materializerKeep &&
        (!!rule.clearMasks || x.live.some((s) => s.kind === 'delete')) &&
        masks(x)) ||
      (!rule.dropMultiLive && multi(x)));
}

/** The source's registers with their retained LIVE siblings (n5′: every retained sibling). */
export function liveRegs(
  source: readonly RegisterCheckpoint[],
  st: Store,
  keepCovered = false,
): LiveReg[] {
  const regs = new Map<string, LiveReg>();
  for (const r of source) {
    if (regs.has(pathKey(r.path)) || !r.siblings.length) continue;
    regs.set(pathKey(r.path), {
      path: r.path,
      live: keepCovered ? r.siblings : st.siblings(r.path),
    });
  }
  return [...regs.values()];
}

/**
 * D4′ + D-a′ + D3″: the store's retained LIVE siblings (`siblings(path)`), original dots, no marks;
 * registers dropped by `keepRule`; kept registers carry their epoch baseline.
 */
export function reaperSeed(
  source: readonly RegisterCheckpoint[],
  rule: SeedRule = {},
): RegisterCheckpoint[] {
  const st = createRegisterStore();
  st.load(source);
  // S2: the seed IS the real store's `compactionSeed()`; the harness rule below runs only
  // for the seed-rule neuters (each a deliberate departure the real store does not offer)
  if (!SEED_NEUTERS.some((k) => rule[k])) return st.compactionSeed();
  const all = liveRegs(source, st, rule.keepCovered);
  const baseline = (path: readonly Key[]): { epoch?: number } => {
    if (rule.noSeedBaselines) return {};
    const e = st.maxEpoch(path);
    return e > 0 ? { epoch: e } : {};
  };
  const keep = keepRule(all, rule);
  const seed: RegisterCheckpoint[] = all.filter(keep).map((x) => ({
    path: x.path,
    siblings: [...x.live],
    water: {},
    ...baseline(x.path),
  }));
  if (rule.materializerKeep) {
    // r3: a dropped tombstone is kept iff its path shows in the DEFAULT fold's materialization
    for (const x of all
      .filter((y) => !keep(y) && y.live.some((s) => s.kind === 'delete'))
      .sort((a, b) => a.path.length - b.path.length)) {
      if (lookup(materializeRegs(seed), x.path).found)
        seed.push({
          path: x.path,
          siblings: [...x.live],
          water: {},
          ...baseline(x.path),
        });
    }
  }
  return seed;
}

/** Migration / rollback seed: a SUPPLIED value, minted as ONE root sibling of the new instance. */
export const storeOf = (regs: readonly RegisterCheckpoint[]): Store => {
  const st = createRegisterStore();
  st.load(regs);
  return st;
};

export const mintedSeed = (
  value: unknown,
  instance: string,
  stamp: Hlc,
): RegisterCheckpoint[] => [
  {
    path: [],
    siblings: [rootSibling(instance, stamp, value === undefined ? {} : value)],
    water: {},
  },
];

// ─── relay model: admission, receipts, journal, cut, recovery ───────────────

export type Policy = 'replay' | 'discard';
export type Reason =
  | 'genesis'
  | 'reaper'
  | 'migration'
  | 'rollback'
  | 'consensus';
export type Extent = ReadonlyMap<string, ReadonlyMap<string, Hlc>>;
export type StampTable = Readonly<Record<string, Hlc>>;

export type Gen = {
  readonly index: number;
  readonly instance: string;
  readonly reason: Reason;
  readonly policy: Policy;
  /** The registers the seed came from: the relay's C store at the cut, or a rollback snapshot. */
  readonly source: readonly RegisterCheckpoint[];
  readonly seed: readonly RegisterCheckpoint[];
  /** The FROZEN SEED EXTENT — per path, per origin, the highest retained stamp. */
  readonly extent: Extent;
  /** D-f: per origin, the highest stamp the room held before the cut (incl. this seed's dots). */
  readonly preCutMax: StampTable;
  /** The ORACLE's own preCutMax, from its own record of every dot held before the cut. */
  readonly oPreCutMax: ReadonlyMap<string, OStamp>;
  /** D-c: the members ready at the cut, and the intents pending in their outboxes then. */
  readonly census?: ReadonlySet<string>;
  readonly censusPending?: ReadonlySet<string>;
};

export const seedExtent = (seed: readonly RegisterCheckpoint[]): Extent => {
  const ext = new Map<string, Map<string, Hlc>>();
  for (const r of seed) {
    let m = ext.get(pathKey(r.path));
    if (!m) ext.set(pathKey(r.path), (m = new Map()));
    for (const s of r.siblings) {
      const cur = m.get(s.origin);
      if (!cur || compareHlc(s.hlc, cur) > 0) m.set(s.origin, s.hlc);
    }
  }
  return ext;
};
export const extentCanon = (e: Extent): string =>
  JSON.stringify(
    [...e]
      .map(([k, m]) => [k, [...m].sort(([a], [b]) => (a < b ? -1 : 1))])
      .sort(),
  );
export const raise = (t: Record<string, Hlc>, o: string, h: Hlc): void => {
  if (!t[o] || compareHlc(h, t[o]) > 0) t[o] = h;
};

export type Admission = {
  settled: Record<string, Hlc>;
  /** Exemption floor: the first stamp admitted from each origin in THIS generation. */
  first: Record<string, Hlc>;
  nextVersion: Map<string, number>;
  admitted: Set<string>;
};
export const newAdmission = (): Admission => ({
  settled: {},
  first: {},
  nextVersion: new Map(),
  admitted: new Set(),
});
export const cloneAdmission = (a: Admission): Admission => ({
  settled: { ...a.settled },
  first: { ...a.first },
  nextVersion: new Map(a.nextVersion),
  admitted: new Set(a.admitted),
});
export const keyOfEnv = (e: OpEnvelope): string => `${e.origin}#${e.version}`;
export const gkey = (e: OpEnvelope): string => `${e.instance}:${keyOfEnv(e)}`;
export const maxOf = (r: Admission, origin: string): number => {
  let max = 0;
  for (const key of r.admitted) {
    const [o, v] = key.split('#');
    if (o === origin) max = Math.max(max, Number(v));
  }
  return max;
};

/**
 * C5 admission: duplicate and below-max refused. Settled follows the contiguous admitted prefix of
 * THIS generation and a hole stops it (obligation i); `bridge` (n15) jumps holes. `first` is
 * the first SUCCESSFULLY admitted envelope of the origin in this generation (an old-HLC verbatim
 * replay included).
 */
export const admit = (r: Admission, e: OpEnvelope, bridge = false): boolean => {
  if (r.admitted.has(keyOfEnv(e))) return false;
  if (e.version < maxOf(r, e.origin)) return false;
  r.admitted.add(keyOfEnv(e));
  if (!r.first[e.origin]) r.first[e.origin] = e.hlc;
  const next = r.nextVersion.get(e.origin);
  if (next === undefined || e.version === next || bridge) {
    r.nextVersion.set(e.origin, e.version + 1);
    r.settled[e.origin] = e.hlc;
  }
  return true;
};

/**
 * Below-max delivery: the replica's admission verdict is the REAL `admitLocal` (the session's), over the replica's
 * evidence as the client keeps it (the origin's exact admitted versions as ranges). The harness's
 * own C5 `admit` still records the evidence and is the differential oracle (class `admitLocal`).
 */
export const clientView = (r: Admission, origin: string) => {
  const versions: number[] = [];
  for (const key of r.admitted) {
    const at = key.lastIndexOf('#');
    if (key.slice(0, at) === origin) versions.push(Number(key.slice(at + 1)));
  }
  versions.sort((a, b) => a - b);
  const ranges: [number, number][] = [];
  for (const v of versions) {
    const last = ranges[ranges.length - 1];
    if (last && v === last[1] + 1) last[1] = v;
    else ranges.push([v, v]);
  }
  return {
    ranges: new Map(ranges.length ? [[origin, createRanges(ranges)]] : []),
    settled: new Map<string, Hlc>(),
    firstStamps: new Map<string, Hlc>(),
  };
};

/** D7: per ENVELOPE origin, per generation, the exact admitted version set (and its maximum). */
export type Receipts = Map<
  string,
  Map<string, { through: number; versions: Set<number> }>
>;
export const cloneReceipts = (r: Receipts): Receipts =>
  new Map(
    [...r].map(([o, m]) => [
      o,
      new Map(
        [...m].map(([i, x]) => [
          i,
          { through: x.through, versions: new Set(x.versions) },
        ]),
      ),
    ]),
  );
export const receiptsCanon = (r: Receipts): string =>
  JSON.stringify(
    [...r]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([o, m]) => [
        o,
        [...m]
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([i, x]) => [
            i,
            x.through,
            [...x.versions].sort((a, b) => a - b),
          ]),
      ]),
  );

export type JournalEntry =
  | { readonly kind: 'env'; readonly env: OpEnvelope }
  | { readonly kind: 'cut'; readonly gen: Gen }
  /** A refusal is durable — a late duplicate of a refused envelope is refused again (D-b″: replied again). */
  | {
      readonly kind: 'refuse';
      readonly key: string;
      readonly cause: ConflictCause;
    };

/** What the relay persists and recovers (C8 + D-f obligation ii: extent, preCutMax, floors). */
export type RelayCore = {
  instance: string;
  stores: Store[];
  admission: Admission;
  receipts: Receipts;
  extent: Extent;
  preCutMax: StampTable;
  /** The highest stamp per origin the room has ever held (admitted or seeded): preCutMax at the next cut. */
  everMax: Record<string, Hlc>;
  /** Envelopes of this generation the relay refused (journaled), with the refusal's cause. */
  refused: Map<string, ConflictCause>;
  /** n3′: keep the whole baseline table across the cut. */
  carryBaselines?: boolean;
  /** n15: settled bridges holes. */
  bridgeHoles?: boolean;
  /** n31 (data loss): skip the register ingest of some admitted envelopes; accounting kept. */
  omitIngest?: boolean;
  /** n32 (data loss): ingest a corrupted value for some admitted envelopes; accounting kept. */
  corruptIngest?: boolean;
  /** n36 (suppression loss): ingest some admitted envelopes WITHOUT their cites — the watermark is lost, the sibling and all accounting kept. */
  dropWater?: boolean;
  /** n43 (hidden effect): raise water[origin] to an admitted, uncited sibling's own stamp; sibling + accounting kept. */
  excessWater?: boolean;
};
/** The data-loss neuters' victims: every envelope whose version is 3 mod 4. */
export const victim = (e: OpEnvelope): boolean => e.version % 4 === 3;
/**
 * n43 (a retention defect, never the register code — `settle`/`load` raise water only from
 * cites): water[origin] at `path` raised to `hlc` on every given store, the sibling left in place.
 */
export const excessWater = (
  stores: readonly Store[],
  path: readonly Key[],
  origin: string,
  hlc: Hlc,
) => {
  for (const s of stores)
    s.load([{ path, siblings: [], water: { [origin]: hlc } }]);
};

/** n43c (a retention defect): the register at `path` removed whole from every given store. */
export const dropRegister = (
  stores: readonly Store[],
  path: readonly Key[],
) => {
  for (const s of stores) {
    const rest = s
      .checkpoint()
      .filter((r) => pathKey(r.path) !== pathKey(path));
    s.reset();
    s.load(rest);
  }
};

export function applyEntry(core: RelayCore, entry: JournalEntry): boolean {
  if (entry.kind === 'refuse') {
    core.refused.set(entry.key, entry.cause);
    return false;
  }
  if (entry.kind === 'cut') {
    // D2/D3″: mint, reset registers + baseline table + admission evidence, load the seed (which
    // carries its retained registers' baselines); receipts survive (D7); extent/preCutMax frozen
    const g = entry.gen;
    core.instance = g.instance;
    core.extent = g.extent;
    core.preCutMax = g.preCutMax;
    for (const s of core.stores) {
      const baselines = core.carryBaselines
        ? s.checkpoint().map((r) => ({
            path: r.path,
            siblings: [],
            water: {},
            epoch: r.epoch,
          }))
        : [];
      s.reset();
      s.load(g.seed);
      s.load(baselines);
    }
    for (const r of g.seed)
      for (const s of r.siblings) raise(core.everMax, s.origin, s.hlc);
    core.admission = newAdmission();
    core.refused = new Map();
    return false;
  }
  const e = entry.env;
  if (e.instance !== core.instance)
    throw new Error(
      `inconsistent checkpoint: ${gkey(e)} replayed into generation ${core.instance}`,
    );
  if (!admit(core.admission, e, core.bridgeHoles)) return false;
  const stored: OpEnvelope =
    core.corruptIngest && victim(e)
      ? {
          ...e,
          ops: e.ops.map((op) =>
            op.kind === 'set' ? { ...op, next: 'corrupt' } : op,
          ),
        }
      : core.dropWater && victim(e)
        ? { ...e, ops: e.ops.map((op) => ({ ...op, cites: [] })) }
        : e;
  if (!(core.omitIngest && victim(e)))
    for (const s of core.stores) s.ingest(stored);
  if (core.excessWater && victim(e)) {
    // n43 at a commit: the victim's first `set`, still live (uncited) on every store, is hidden
    const op = e.ops.find((x) => x.kind === 'set');
    const live = (s: Store): boolean =>
      !!op &&
      s
        .siblings(op.path)
        .some((x) => x.origin === e.origin && !compareHlc(x.hlc, e.hlc));
    if (op && core.stores.every(live))
      excessWater(core.stores, op.path, e.origin, e.hlc);
  }
  raise(core.everMax, e.origin, e.hlc);
  let byInstance = core.receipts.get(e.origin);
  if (!byInstance) core.receipts.set(e.origin, (byInstance = new Map()));
  let rc = byInstance.get(e.instance);
  if (!rc)
    byInstance.set(e.instance, (rc = { through: 0, versions: new Set() }));
  rc.versions.add(e.version);
  rc.through = Math.max(rc.through, e.version);
  return true;
}

/**
 * The SPECIFIED covers (D-f, used by the client pre-check AND the relay tripwire): a cited
 * dot at or below preCutMax[origin] is pre-cut — the frozen seed extent alone answers; above it,
 * the store's live covers ∨ the settled exemption floored at the cited origin's first stamp of this
 * generation (no floor ⇒ no exemption). S2: a THIN WRAPPER over the real relay's `admits`
 * (`@mmstack/mesh-protocol`) — the harness keeps only the context shape. The neuters rewrite the
 * CONTEXT the real function reads, never its code: n14 no extent (an empty extent); n11′ unfloored
 * exemption (every settled origin floored at −∞); n23 the KILLED r3.1 boundary (the cited origin's
 * preCutMax set just below its first stamp of the generation, +∞ without one).
 */
export type CoversMode = {
  readonly noExtent?: boolean;
  readonly unflooredExempt?: boolean;
  readonly firstStampBoundary?: boolean;
};
export type CoversCtx = {
  readonly extent: Extent;
  readonly preCutMax: StampTable;
  readonly admission: Admission;
};
export const extentRecords = new WeakMap<
  Extent,
  Record<string, Record<string, Hlc>>
>();
/** The wire shape of a frozen extent (cached: an extent never changes within its generation). */
export const extentRecord = (
  e: Extent,
): Record<string, Record<string, Hlc>> => {
  let r = extentRecords.get(e);
  if (!r) {
    r = Object.fromEntries([...e].map(([k, m]) => [k, Object.fromEntries(m)]));
    extentRecords.set(e, r);
  }
  return r;
};
export const BELOW_ALL: Hlc = { p: Number.NEGATIVE_INFINITY, l: 0 };
export const ABOVE_ALL: Hlc = { p: Number.POSITIVE_INFINITY, l: 0 };
export function admits(
  store: Store,
  ctx: CoversCtx,
  path: readonly Key[],
  c: Dot,
  mode: CoversMode = {},
): boolean {
  const fl = ctx.admission.first[c.origin];
  const preCutMax: StampTable = mode.firstStampBoundary
    ? { [c.origin]: fl ? { p: fl.p, l: fl.l - 0.5 } : ABOVE_ALL }
    : ctx.preCutMax;
  return relayAdmits(
    store,
    {
      extent: mode.noExtent ? {} : extentRecord(ctx.extent),
      preCutMax,
      firstStamp: (o) =>
        mode.unflooredExempt && ctx.admission.settled[o]
          ? BELOW_ALL
          : ctx.admission.first[o],
      settled: (o) => ctx.admission.settled[o],
    },
    path,
    c,
  );
}

/**
 * S3: the client's replay pre-check is the REAL `uncoveredCites` (the session's), over the replica's
 * maintained store. The CoversMode neuters rewrite the context it reads, exactly as `admits` above
 * (n23's per-origin boundary is built for every origin the envelope cites).
 */
export function clientCovered(
  store: Store,
  ctx: CoversCtx,
  env: OpEnvelope,
  mode: CoversMode = {},
): boolean {
  let preCutMax: StampTable = ctx.preCutMax;
  if (mode.firstStampBoundary) {
    const t: Record<string, Hlc> = {};
    for (const op of env.ops)
      for (const c of op.cites ?? []) {
        const fl = ctx.admission.first[c.origin];
        t[c.origin] = fl ? { p: fl.p, l: fl.l - 0.5 } : ABOVE_ALL;
      }
    preCutMax = t;
  }
  return !uncoveredCites(
    store,
    {
      extent: mode.noExtent ? {} : extentRecord(ctx.extent),
      preCutMax,
      firstStamp: (o) =>
        mode.unflooredExempt && ctx.admission.settled[o]
          ? BELOW_ALL
          : ctx.admission.first[o],
      settled: (o) => ctx.admission.settled[o],
    },
    env,
  ).length;
}
/**
 * n45 (the pre-receipt-union trim, an r9 finding): an entry is trimmed iff its version is in the receipts of
 * its origin under the instance it was AUTHORED in — a replay receipted under its own (newer)
 * instance escapes it. Same shape and order as the real `trimByReceipts`.
 */
export function trimPerInstance<T extends TailEntry>(
  pending: readonly T[],
  receipts: Receipts,
): { readonly trimmed: T[]; readonly keep: T[] } {
  const sorted = [...pending].sort(
    (a, b) =>
      a.env.version - b.env.version || (a.env.origin < b.env.origin ? -1 : 1),
  );
  const trimmed: T[] = [];
  const keep: T[] = [];
  for (const t of sorted)
    (receipts
      .get(t.env.origin)
      ?.get(t.env.instance)
      ?.versions.has(t.env.version)
      ? trimmed
      : keep
    ).push(t);
  return { trimmed, keep };
}
/**
 * The wire shape of the harness receipts, for the real trim: protocol 6
 * carries one set of exact version ranges per origin for the lineage, the union over every instance.
 * The per-instance split above is the model's own bookkeeping (`through`, the
 * `T3-recrash` detector); the wire never carries it.
 */
export const receiptsWire = (
  r: Receipts,
): Record<string, [number, number][]> => {
  const out: Record<string, [number, number][]> = {};
  for (const [o, m] of r) {
    const union = new Set<number>();
    for (const x of m.values()) for (const v of x.versions) union.add(v);
    const ranges: [number, number][] = [];
    for (const v of [...union].sort((a, b) => a - b)) {
      const last = ranges[ranges.length - 1];
      if (last && v === last[1] + 1) last[1] = v;
      else ranges.push([v, v]);
    }
    out[o] = ranges;
  }
  return out;
};

/** The model's own snapshot debt (see the header): a refusal owes a snapshot at or past its seq. */
export const owedAfterRefusal = (
  owed: number | undefined,
  seq: number,
): number => Math.max(owed ?? 0, seq);
/** The model's own snapshot debt: an install at or past the owed seq completes it. */
export const owedAfterInstall = (
  owed: number | undefined,
  seq: number,
): number | undefined => (owed !== undefined && seq >= owed ? undefined : owed);

// ─── the world ───────────────────────────────────────────────────────────────

/** Neuters (teeth) and pin variants. The default is the specification. */
export type Variant = SeedRule &
  CoversMode & {
    readonly noReceipts?: boolean; // n2
    readonly carryBaselines?: boolean; // n3′
    readonly noReplicaFence?: boolean; // n4
    readonly noBudget?: boolean; // n7
    readonly checkpointNoReceipts?: boolean; // n8
    readonly noPrecheck?: boolean; // n9: the client emits every replay
    readonly authorDuringRebase?: boolean; // n10: D9 off
    readonly checkpointNoExtent?: boolean; // n13a: relay checkpoints omit the frozen extent
    readonly checkpointNoFloors?: boolean; // n13b: relay checkpoints omit the exemption floors
    readonly bridgeHoles?: boolean; // n15
    readonly countAllLone?: boolean; // n17: the OLD budget metric (demonstration)
    readonly nonAtomicInstall?: boolean; // n18: welcome installation persisted in stages
    readonly nonAtomicReplay?: boolean; // n19: replay step persisted in stages
    readonly eagerSettle?: boolean; // n20: over-eager collection at the relay
    readonly acceptStale?: boolean; // n21: install every welcome
    readonly noFloorRestore?: boolean; // n22: a reload forgets the client floors
    readonly ignoreDrop?: boolean; // n25: the author ignores a relay refusal
    readonly reapplyAdmitted?: boolean; // n26: installation re-applies own writes the welcome already admitted
    readonly forgetRefusals?: boolean; // n27: the relay forgets refusals (a late duplicate is admitted)
    readonly silentRefusals?: boolean; // n30: a resend of a refused envelope gets no reply (r4.1 fast path)
    readonly recordNoGen?: boolean; // n33: the client record omits the generation record fields
    readonly acceptOlderSnapshot?: boolean; // n34: install a same-generation snapshot older than ingested traffic
    readonly noReplicaDedup?: boolean; // n35: a replica re-ingests a duplicate delivery of the same envelope
    readonly trimByMax?: boolean; // pin: trim by admittedThrough
    readonly noScenarios?: boolean; // the driver without the extent, carry and newer-sibling scenario steps
    readonly cfg?: FoldCfg; // force the replicas' fold configuration
    readonly residual?: boolean; // replicas pick SYNTHESIZING folds (the declared T1 residual sweep)
    readonly omitIngest?: boolean; // n31: data loss — admitted, receipted, journaled, NOT ingested
    readonly corruptIngest?: boolean; // n32: data loss — a retained value corrupted
    readonly dropWater?: boolean; // n36: suppression loss — a watermark lost, sibling + accounting kept
    readonly ungatedFresh?: boolean; // n40: r5's harness-only discrimination — fresh writes skip the gate
    readonly dedupBeforeSeq?: boolean; // n38: a deduplicated relay echo returns before seq knowledge advances (r5)
    readonly noPeerRetain?: boolean; // n38b: peer-held envelopes are not re-ingested after a snapshot install
    readonly noOwed?: boolean; // n37: no durable rehydration-owed flag (a rejected rehydrate is never retried)
    readonly dishonestReady?: boolean; // n39: member C declares ready whenever pressed, tail or not
    readonly silentFill?: boolean; // n41: the ready flag is not re-sent when the outbox fills
    readonly citePeer?: boolean; // n42: fresh writes stamp from the FULL view, citing peer-held dots (r6)
    readonly excessWatermark?: boolean; // n43: at a commit, water raised over an acked uncited sibling (both twins)
    readonly excessWatermarkAtCut?: boolean; // n43b: the same, just before a reaper/consensus cut, after the last check
    readonly dropRegisterAtCut?: boolean; // n43c: at n43b's point, the newest acked set's whole register removed (both twins)
    readonly ancestorMerge?: boolean; // n44: the oracle's array merge is NOT path-closed (merge = ancestor `prev`)
    readonly noArrays?: boolean; // the driver without the r9 steps (the r8.1 generator)
    readonly noN8Step?: boolean; // the driver without the N8 container step (what the model reached before r9)
    readonly persistRegisters?: boolean; // r9: the OLD replica — its record also holds registers, seq knowledge and peer-held envelopes
    readonly trimPerInstance?: boolean; // n45: the pre-receipt-union trim — exact membership per (origin, instance, version)
    readonly r7Ledger?: boolean; // off: the r7 ledger (retention + suppression only) — the Q3 pin's gap
    readonly reorder?: boolean; // a transport that delivers one origin's relay-sequenced envelopes out of order
    readonly gapDrops?: boolean; // neuter: a below-max relay delivery is dropped silently (no snapshot owed)
  };

/** The intent unit (D-e): one authored ENVELOPE — its raw op list and one bump flag. */
export type Intent = {
  readonly id: string;
  readonly replica: string;
  readonly raws: readonly StoreOp[];
  readonly bump: boolean;
  readonly reauthorOf?: string;
};
export type TailEntry = {
  readonly intent: Intent;
  readonly instance: string;
  readonly version: number;
  readonly env: OpEnvelope;
};
export type ConflictCause =
  | 'uncovered'
  | 'unauthorized'
  | 'refused-cite'
  | 'refused-epoch';
export type Conflict = {
  readonly entry: TailEntry;
  readonly cause: ConflictCause;
};
/**
 * D-d: a welcome is a MESSAGE — queued, reorderable, duplicable. It carries the generation record
 * (P-1): the CUT's own welcome carries the immutable `seed`; every later welcome of the
 * generation carries the CURRENT registers; all carry the immutable record fields (extent,
 * preCutMax, policy, index) and the first stamps / receipts as of their seq.
 */
export type Welcome = {
  readonly instance: string;
  readonly index: number;
  readonly seq: number;
  readonly policy: Policy;
  readonly seed?: readonly RegisterCheckpoint[];
  readonly registers?: readonly RegisterCheckpoint[];
  readonly extent: Extent;
  readonly preCutMax: StampTable;
  readonly admission: Admission;
  readonly receipts: Receipts;
};
/** The generation record fields the client keeps in its durable record: never read from history. */
export type GenRecord = {
  readonly index: number;
  readonly policy: Policy;
  readonly extent: Extent;
  readonly preCutMax: StampTable;
};

export type Replica = {
  readonly id: string;
  /** The boot origin: a reboot mints a new one while the old origin's persisted tail is resent. */
  origin: string;
  boots: number;
  instance: string;
  seq: number;
  /** The installed generation's record fields (from the welcome; persisted with the client record). */
  gen: GenRecord;
  cfg: FoldCfg;
  u: Fold;
  c: Fold;
  /**
   * The RELAY-KNOWN view the replica stamps from: loaded from the installed welcome, fed its own
   * envelopes and every RELAY-delivered envelope it admitted (deduplicated echoes included), never a
   * peer copy. Fresh writes cite only what it holds (n42 stamps from `u`, peer copies included).
   */
  rk: Fold;
  /**
   * P-2: the client's own RegisterStore for `covers` — loaded from the installed welcome, fed every
   * envelope the folds ingest, settled with the C twin. The pre-check reads it (never a fold API).
   */
  cov: Store;
  admission: Admission;
  /** Persisted outbox: every emitted entry not yet trimmed by a receipt. */
  tail: TailEntry[];
  /** D9: a rebase in progress: the replay cursor = the remaining old-generation entries, in order. */
  rebase?: { remaining: TailEntry[] };
  version: number;
  intents: number;
  /** D6′ surface: conflicts not yet resolved (discard | re-author). */
  unresolved: Conflict[];
  /** In transit to this replica (not durable). */
  inbox: Welcome[];
  connected: boolean;
  pressed: boolean;
  /** T3-apply: per intent, the fold ingest invocations in the CURRENT fold lifetime (memory only). */
  applied: Map<string, number>;
  /** Classifications not yet durable: committed to the observer's outcomes when the record persists. */
  pending: { id: string; kind: 'conflicts' | 'discarded' | 'trimmed' }[];
  /** Set by a reload: the outbox may hold envelopes refused before the crash, until the next resend. */
  resendOwed: boolean;
  /**
   * r9 (as in the real client): false from a restart of the NO-PERSIST replica until a welcome
   * installs — it holds no registers (only its own pending writes re-applied), so it shows no view
   * the properties compare, and its replay waits for the install (D9). Memory only.
   */
  installed: boolean;
  /**
   * Welcome order: the highest relay seq of a RELAY-delivered envelope of this generation,
   * ingested or deduplicated (the property checks the verifier's own delivered history instead).
   */
  maxSeq: number;
  /** Peer-copied (unsequenced) envelopes of this generation not yet echoed by the relay. */
  peerHeld: Map<string, OpEnvelope>;
  /** The relay seq of the last refusal whose rehydration is still owed (durable). */
  rehydrateOwed?: number;
  /**
   * Own envelopes the client KNOWS the relay admitted — the relay's answers to its own sends
   * and the admission sets of installed welcomes. Memory only; feeds the ready declaration ONLY
   * (trimming stays receipt-only, D7's worst case).
   */
  acked: Set<string>;
};

/** D-d: the client's durable record, persisted as ONE unit. */
export type ClientRecord = {
  origin: string;
  boots: number;
  instance: string;
  seq: number;
  gen: GenRecord;
  u: RegisterCheckpoint[];
  c: RegisterCheckpoint[];
  rk: RegisterCheckpoint[];
  cov: RegisterCheckpoint[];
  floorsU: ReturnType<Fold['emissionFloors']>;
  floorsC: ReturnType<Fold['emissionFloors']>;
  floorsK: ReturnType<Fold['emissionFloors']>;
  admission: Admission;
  tail: TailEntry[];
  rebase?: { remaining: TailEntry[] };
  version: number;
  intents: number;
  unresolved: Conflict[];
  maxSeq: number;
  peerHeld: Map<string, OpEnvelope>;
  rehydrateOwed?: number;
};

export type Outcome = {
  admitted: number;
  conflicts: number;
  discarded: number;
  trimmed: number;
};

export type World = {
  readonly variant: Variant;
  readonly canBump: (writer: string) => boolean;
  readonly gens: Gen[];
  readonly relay: RelayCore & { u: Store; c: Store };
  readonly journal: JournalEntry[];
  maxHlc: Hlc;
  checkpoint?: {
    at: number;
    registers: RegisterCheckpoint[];
    admission: Admission;
    receipts: Receipts;
    instance: string;
    extent: Extent;
    preCutMax: StampTable;
    everMax: Record<string, Hlc>;
    refused: Map<string, ConflictCause>;
  };
  recovered?: RelayCore;
  readonly replicas: Map<string, Replica>;
  /** Envelope origin → the replica (principal) that owns it, across reboots. */
  readonly owner: Map<string, string>;
  readonly envs: Map<string, OpEnvelope>;
  readonly authored: Map<string, OpEnvelope[]>;
  readonly envIntent: Map<string, Intent>;
  /** The relay's admission seq (journal position) per admitted envelope: a relay delta carries it. */
  readonly seqOf: Map<string, number>;
  readonly replayed: Set<string>;
  /** Envelopes the relay refused (D-b): none may remain in any outbox. */
  readonly refused: Set<string>;
  readonly outcomes: Map<string, Outcome>;
  readonly dots: { instance: string; path: readonly Key[]; dot: Dot }[];
  /** T3: the acknowledged-effect LEDGER (records per acked op; discharges). */
  readonly ledger: Ledger;
  /** The oracle's own record of every dot the room has held (admitted or seeded), for its preCutMax. */
  readonly held: OCite[];
  readonly disk: Map<string, ClientRecord>;
  /** VERIFIER: per replica, the envelopes it ingested by PEER copy and has not seen echoed. */
  readonly peerIngested: Map<string, Set<string>>;
  /** VERIFIER: per replica, every RELAY-delivered envelope (ingested or deduplicated) — the delivered history. */
  readonly relayDelivered: Map<string, Set<string>>;
  /** Below-max delivery (an oracle): relay-delivered envelopes a replica did not admit, gkey → relay seq; cleared once held. */
  readonly gapLost: Map<string, Map<string, number>>;
  /**
   * VERIFIER: per replica, the refusals it was told of (author replies) whose rehydration has
   * not completed — an install with seq ≥ the refusal's seq completes one. Independent of the flag.
   */
  readonly owedTruth: Map<string, Map<string, number>>;
  /** RELAY state: each connected member's DECLARED ready flag and the instance it was declared in. */
  readonly declared: Map<string, { ready: boolean; instance: string }>;
  /** VERIFIER: intents a (dishonest) census member still held when its consensus cut fired (n39). */
  readonly leaked: Set<string>;
  /** D11: the run's HARD budget, evaluated after EVERY admitted commit (and at every step end). */
  budget?: number;
  clock: number;
  readonly violations: Map<string, string>;
  readonly n: Record<string, number>;
};

export const fail = (w: World, cls: string, msg: string): void => {
  if (!w.violations.has(cls)) w.violations.set(cls, msg);
  w.n[`v:${cls}`] = (w.n[`v:${cls}`] ?? 0) + 1;
};
export const count = (w: World, k: string, by = 1): void => {
  w.n[k] = (w.n[k] ?? 0) + by;
};
export const genOf = (w: World, instance: string): Gen =>
  w.gens.find((g) => g.instance === instance) as Gen;
export const dotEq = (a: { origin: string; hlc: Hlc }, b: Dot): boolean =>
  a.origin === b.origin && compareHlc(a.hlc, b.hlc) === 0;
/** A generation's own origin (genesis or a minted seed's root sibling): never an acknowledged envelope. */
export const genInstance = (w: World, origin: string): boolean =>
  w.gens.some((g) => g.instance === origin);
export const outcomeOf = (w: World, id: string): Outcome => {
  let o = w.outcomes.get(id);
  if (!o)
    w.outcomes.set(
      id,
      (o = { admitted: 0, conflicts: 0, discarded: 0, trimmed: 0 }),
    );
  return o;
};
export const ownerOf = (w: World, origin: string): Replica | undefined => {
  const id = w.owner.get(origin);
  return id ? w.replicas.get(id) : undefined;
};

export function createWorld(
  ids: readonly string[],
  variant: Variant = {},
  canBump: (writer: string) => boolean = () => true,
  rootless = false,
): World {
  const seed: RegisterCheckpoint[] = rootless
    ? []
    : [
        {
          path: [],
          siblings: [rootSibling('g0', { p: 1, l: 0 }, INITIAL)],
          water: {},
        },
      ];
  const preCutMax: Record<string, Hlc> = {};
  for (const r of seed)
    for (const s of r.siblings) raise(preCutMax, s.origin, s.hlc);
  const held: OCite[] = seed.flatMap((r) =>
    r.siblings.map((s) => ({ origin: s.origin, hlc: s.hlc })),
  );
  const genesis: Gen = {
    index: 0,
    instance: 'g0',
    reason: 'genesis',
    policy: 'discard',
    source: [],
    seed,
    extent: seedExtent(seed),
    preCutMax,
    oPreCutMax: oPreCutMax(held),
  };
  const u = createRegisterStore();
  const c = createRegisterStore();
  u.load(seed);
  c.load(seed);
  const w: World = {
    variant,
    canBump,
    gens: [genesis],
    relay: {
      instance: 'g0',
      stores: [u, c],
      u,
      c,
      admission: newAdmission(),
      receipts: new Map(),
      extent: genesis.extent,
      preCutMax,
      everMax: { ...preCutMax },
      refused: new Map(),
      carryBaselines: variant.carryBaselines,
      bridgeHoles: variant.bridgeHoles,
      omitIngest: variant.omitIngest,
      corruptIngest: variant.corruptIngest,
      dropWater: variant.dropWater,
      excessWater: variant.excessWatermark,
    },
    journal: [],
    maxHlc: { p: 1, l: 0 },
    replicas: new Map(),
    owner: new Map(),
    envs: new Map(),
    authored: new Map(),
    envIntent: new Map(),
    seqOf: new Map(),
    replayed: new Set(),
    refused: new Set(),
    outcomes: new Map(),
    dots: seed.flatMap((r) =>
      r.siblings.map((s) => ({
        instance: 'g0',
        path: r.path,
        dot: { origin: s.origin, hlc: s.hlc },
      })),
    ),
    ledger: newLedger(),
    held,
    disk: new Map(),
    peerIngested: new Map(),
    relayDelivered: new Map(),
    gapLost: new Map(),
    owedTruth: new Map(),
    declared: new Map(),
    leaked: new Set(),
    clock: 100,
    violations: new Map(),
    n: {},
  };
  for (const id of ids) {
    const cfg = variant.cfg ?? 'default';
    const fu = foldOf(cfg, id);
    const fc = foldOf(cfg, id);
    const fk = foldOf(cfg, id);
    fu.load(seed);
    fc.load(seed);
    fk.load(seed);
    w.replicas.set(id, {
      id,
      origin: id,
      boots: 0,
      instance: 'g0',
      seq: 0,
      gen: {
        index: 0,
        policy: genesis.policy,
        extent: genesis.extent,
        preCutMax: genesis.preCutMax,
      },
      cfg,
      u: fu,
      c: fc,
      rk: fk,
      cov: storeOf(seed),
      admission: newAdmission(),
      tail: [],
      version: 0,
      intents: 0,
      unresolved: [],
      inbox: [],
      connected: true,
      pressed: false,
      applied: new Map(),
      pending: [],
      resendOwed: false,
      installed: true,
      maxSeq: 0,
      peerHeld: new Map(),
      acked: new Set(),
    });
    w.peerIngested.set(id, new Set());
    w.relayDelivered.set(id, new Set());
    w.gapLost.set(id, new Map());
    w.owedTruth.set(id, new Map());
    w.owner.set(id, id);
    w.authored.set(id, []);
  }
  for (const rep of w.replicas.values()) persist(w, rep);
  return w;
}

// ─── the client's durable record (D-d) ──────────────────────────────────────

export function persist(w: World, rep: Replica): void {
  for (const x of rep.pending) {
    const o = outcomeOf(w, x.id);
    if (x.kind !== 'trimmed' && o.admitted > 0)
      fail(
        w,
        'T3',
        `acked intent ${x.id} reached the tail policy as ${x.kind}`,
      );
    o[x.kind] += 1;
  }
  rep.pending = [];
  // r9 (as in the real client's `SessionRecord`): the record holds NO registers and NO
  // sequence knowledge — the tail (outbox + replay cursor, intents), conflicts, the owed snapshot,
  // the generation fields and admission evidence, the emission floors; `persistRegisters` = the old
  // replica (registers, seq, peer-held envelopes too)
  const full = !!w.variant.persistRegisters;
  w.disk.set(
    rep.id,
    structuredClone({
      origin: rep.origin,
      boots: rep.boots,
      instance: rep.instance,
      seq: full ? rep.seq : 0,
      // n33: a record without the generation record fields (recovery has no extent / preCutMax)
      gen: w.variant.recordNoGen
        ? { ...rep.gen, extent: new Map(), preCutMax: {} }
        : rep.gen,
      u: full ? rep.u.checkpoint() : [],
      c: full ? rep.c.checkpoint() : [],
      rk: full ? rep.rk.checkpoint() : [],
      cov: full ? rep.cov.checkpoint() : [],
      floorsU: rep.u.emissionFloors(),
      floorsC: rep.c.emissionFloors(),
      floorsK: rep.rk.emissionFloors(),
      // admission evidence is not folded; a restart takes it from its welcome
      admission: full ? rep.admission : newAdmission(),
      tail: rep.tail,
      rebase: rep.rebase,
      version: rep.version,
      intents: rep.intents,
      unresolved: rep.unresolved,
      maxSeq: full ? rep.maxSeq : 0,
      peerHeld: full ? rep.peerHeld : new Map(),
      // the real record holds no owed snapshot; a restart asks for a snapshot anyway
      rehydrateOwed: full ? rep.rehydrateOwed : undefined,
    }),
  );
}

/**
 * A crash: the replica comes back from its persisted record ALONE (memory is gone; messages in
 * transit to it are lost, so it asks for a fresh welcome). A `reboot` continues the record's origin
 * and its version counter (one origin per journal).
 */
export function reload(w: World, rep: Replica, reboot = false): void {
  const d = structuredClone(w.disk.get(rep.id) as ClientRecord);
  rep.boots = d.boots;
  rep.origin = d.origin;
  if (reboot) {
    rep.boots += 1;
    count(w, 'reboots');
  }
  const mk = (
    cp: RegisterCheckpoint[],
    floors: ClientRecord['floorsU'],
  ): Fold => {
    const f = foldOf(rep.cfg, rep.origin);
    f.load(cp);
    if (!w.variant.noFloorRestore) f.restoreFloors(floors);
    return f;
  };
  rep.u = mk(d.u, d.floorsU);
  rep.c = mk(d.c, d.floorsC);
  rep.rk = mk(d.rk, d.floorsK);
  rep.cov = storeOf(d.cov);
  rep.instance = d.instance;
  rep.seq = d.seq;
  rep.gen = d.gen;
  rep.admission = d.admission;
  rep.tail = d.tail;
  rep.rebase = d.rebase;
  rep.version = d.version;
  rep.intents = d.intents;
  rep.unresolved = d.unresolved;
  rep.applied = new Map(); // rebuilt folds: a new fold lifetime
  rep.maxSeq = d.maxSeq;
  rep.peerHeld = d.peerHeld;
  rep.rehydrateOwed = d.rehydrateOwed;
  rep.installed = !!w.variant.persistRegisters;
  if (!rep.installed) {
    // r9 NO-PERSIST restart: no registers, no seq (hello without seq); the pending writes of the
    // record's generation are re-applied over the empty folds; unsequenced peer copies are gone with
    // the memory (production relay rooms carry none), so the verifier forgets them too
    (w.peerIngested.get(rep.id) as Set<string>).clear();
    (w.gapLost.get(rep.id) as Map<string, number>).clear();
    // the evidence starts empty; the re-applied own writes join it as an own mint does
    for (const t of rep.tail)
      if (t.instance === rep.instance) {
        repAdmit(w, rep, t.env);
        ingestApply(w, rep, t.env, true);
      }
    count(w, 'restartsNoRegisters');
  }
  rep.inbox = [];
  rep.pending = []; // classifications that never became durable are gone with the memory
  rep.pressed = false;
  rep.acked = new Set();
  declare(w, rep);
  rep.resendOwed = true;
  postWelcome(w, rep);
  // a reboot sends nothing before its welcome; the welcome's install resends
  // the outbox (D-b″: a refusal whose Conflict did not persist is replied again then)
  if (rep.rebase) count(w, 'reloadMidReplay');
  count(w, 'crashes');
  persist(w, rep);
}

/** The client record's own consistency: an outbox never holds an entry of another generation. */
export function recordCheck(w: World, rep: Replica): void {
  const stray = rep.tail.find((t) => t.instance !== rep.instance);
  if (stray)
    fail(
      w,
      'crash',
      `${rep.id} on ${rep.instance} holds ${gkey(stray.env)} in its outbox outside any rebase`,
    );
}

// ─── emission ────────────────────────────────────────────────────────────────

export function oracleView(w: World, rep: Replica): OState {
  const envs: OpEnvelope[] = [];
  for (const k of rep.admission.admitted) {
    const e = w.envs.get(`${rep.instance}:${k}`);
    if (e) envs.push(e);
  }
  const g = genOf(w, rep.instance);
  return oView(g.seed, g.oPreCutMax, envs);
}
export function relayOracleView(w: World): OState {
  const envs: OpEnvelope[] = [];
  for (const k of w.relay.admission.admitted) {
    const e = w.envs.get(`${w.relay.instance}:${k}`);
    if (e) envs.push(e);
  }
  const g = genOf(w, w.relay.instance);
  return oView(g.seed, g.oPreCutMax, envs);
}

/**
 * T3-apply counts ACTUAL APPLICATIONS: every fold `ingest` invocation of a replica, its returned
 * deltas consumed (counted; a local ingest returns none — the local store already holds the edit).
 * At most ONE invocation per intent per FOLD LIFETIME (installation and reload rebuild the folds and
 * rehydrate the application store, which starts a new lifetime). Repeating the SAME envelope counts.
 */
export function ingestApply(
  w: World,
  rep: Replica,
  e: OpEnvelope,
  local: boolean,
  relayKnown = local, // own envelopes and relay deliveries feed the stamping view; peer copies never
): void {
  const opt = local ? { local: true } : undefined;
  const deltas = rep.u.ingest(e, opt);
  rep.c.ingest(e, opt);
  if (relayKnown) rep.rk.ingest(e, opt);
  rep.cov.ingest(e);
  count(w, 'applications');
  count(w, 'deltasConsumed', deltas.length);
  const intent = w.envIntent.get(gkey(e));
  if (!intent) return;
  const n = (rep.applied.get(intent.id) ?? 0) + 1;
  rep.applied.set(intent.id, n);
  if (n > 1)
    fail(
      w,
      'T3-apply',
      `${rep.id} applied intent ${intent.id} ${n} times in one fold lifetime (${gkey(e)})`,
    );
}

/** The PATH ENCODING / shape precondition: everything the harness puts on the wire passes `validateEnvelope`. */
export const wireCheck = (w: World, env: OpEnvelope): void => {
  const bad = validateEnvelope(env);
  if (bad)
    fail(
      w,
      'wire',
      `${gkey(env)} is malformed (${bad}): ${JSON.stringify(env.ops)}`,
    );
};

/** Put an envelope on the wire from a replica: outbox, queue, local ingest. */
export function put(
  w: World,
  rep: Replica,
  intent: Intent,
  env: OpEnvelope,
): TailEntry {
  wireCheck(w, env);
  const entry: TailEntry = {
    intent,
    instance: env.instance,
    version: env.version,
    env,
  };
  rep.tail.push(entry);
  w.envs.set(gkey(env), env);
  w.envIntent.set(gkey(env), intent);
  if (!w.authored.has(env.origin)) w.authored.set(env.origin, []);
  (w.authored.get(env.origin) as OpEnvelope[]).push(env);
  for (const op of env.ops)
    w.dots.push({
      instance: env.instance,
      path: op.path,
      dot: { origin: env.origin, hlc: env.hlc },
    });
  repAdmit(w, rep, env);
  ingestApply(w, rep, env, true);
  if (!w.variant.silentFill) declare(w, rep); // the outbox filled: not ready
  return entry;
}

/**
 * D6-engine, PER CITE: every cite an engine verb emits is covered by the oracle over its own view.
 * A cite of a dot that THIS generation admitted (or this replica applied) yet sits at or below its
 * origin's preCutMax — a replayed refused-hole op — is the D-f residual, classed `D6-residual`.
 */
/** The dots of every envelope `admitted` names in generation `instance`, as `origin@p.l`. */
export function generationDots(
  w: World,
  instance: string,
  admitted: ReadonlySet<string>,
): Set<string> {
  const genDots = new Set<string>();
  for (const k of admitted) {
    const e = w.envs.get(`${instance}:${k}`);
    if (e) genDots.add(`${e.origin}@${e.hlc.p}.${e.hlc.l}`);
  }
  return genDots;
}

export function engineCheck(
  w: World,
  rep: Replica,
  env: OpEnvelope,
  what: string,
): void {
  const genDots = generationDots(w, rep.instance, rep.admission.admitted);
  for (const c of oUncovered(oracleView(w, rep), env)) {
    const residual = genDots.has(`${c.origin}@${c.hlc.p}.${c.hlc.l}`);
    fail(
      w,
      residual ? 'D6-residual' : 'D6-engine',
      `${what} ${gkey(env)} emits uncovered cite ${c.origin}@${c.hlc.p}.${c.hlc.l}`,
    );
  }
}

/**
 * Every cite of a fresh write names a dot the ROOM held (seeded or admitted
 * by the relay, `held`) or one of the author's own dots — never peer-only evidence.
 */
export function disciplineCheck(
  w: World,
  rep: Replica,
  ops: readonly SyncOp[],
): void {
  for (const op of ops)
    for (const c of op.cites ?? []) {
      if (ownerOf(w, c.origin)?.id === rep.id) continue;
      if (
        w.held.some(
          (h) => h.origin === c.origin && compareHlc(h.hlc, c.hlc) === 0,
        )
      )
        continue;
      fail(
        w,
        'stamp-discipline',
        `${rep.id} cites ${c.origin}@${c.hlc.p}.${c.hlc.l}, never relay-held`,
      );
    }
}

/**
 * Below-max delivery: the world clock as an HLC with a logical counter: three ticks share one physical part, so
 * consecutive writes (of one origin or of several) repeat `p` and differ in `l`. Lexicographic order
 * follows the clock, so causality is unchanged; two origins never mint an identical stamp.
 */
export const stampAt = (clock: number): Hlc => ({
  p: Math.floor(clock / 3) + 1,
  l: clock % 3,
});

/** Author one intent (an op LIST + one bump flag) from the replica's own fold. Refused while a rebase runs (D9). */
export function author(
  w: World,
  id: string,
  raw: StoreOp | readonly StoreOp[],
  opt: {
    bump?: boolean;
    lower?: (op: SyncOp) => SyncOp;
    reauthorOf?: string;
  } = {},
): TailEntry | null {
  const rep = w.replicas.get(id) as Replica;
  if (rep.rebase && !w.variant.authorDuringRebase) {
    count(w, 'authorBlockedByRebase');
    return null;
  }
  const raws = Array.isArray(raw)
    ? (raw as readonly StoreOp[])
    : [raw as StoreOp];
  const intent: Intent = {
    id: `${id}:${++rep.intents}`,
    replica: id,
    raws,
    bump: !!opt.bump,
    reauthorOf: opt.reauthorOf,
  };
  // HONEST STAMPING: cite only what the relay delivered (welcome, sequenced delta) or own dots —
  // the replica still FOLDS peer copies for display, it never cites them; n42 stamps from the full view
  let ops = (w.variant.citePeer ? rep.u : rep.rk).stamp(raws, {
    bump: intent.bump,
  });
  if (opt.lower) ops = ops.map(opt.lower);
  disciplineCheck(w, rep, ops);
  w.clock += 1;
  rep.version += 1;
  const env: OpEnvelope = {
    proto: MESH_PROTO_VERSION,
    instance: rep.instance,
    policyVersion: 0,
    origin: rep.origin,
    writer: rep.id,
    version: rep.version,
    hlc: stampAt(w.clock),
    ops,
  };
  engineCheck(w, rep, env, opt.reauthorOf ? 'reauthor' : 'fresh');
  return put(w, rep, intent, env);
}

// ─── ingress, refusal, welcomes ─────────────────────────────────────────────

/** Classify a tail entry that will never be admitted (durable with the client record). */
export function classify(
  w: World,
  rep: Replica,
  t: TailEntry,
  kind: 'conflicts' | 'discarded',
): void {
  rep.pending.push({ id: t.intent.id, kind });
  count(w, kind);
  if (w.leaked.has(t.intent.id)) count(w, `censusLeak:${kind}`); // n39: counted, never hidden
}

export const dotKey = (origin: string, hlc: OStamp): string =>
  `${origin}@${hlc.p}.${hlc.l}`;
export const selfCite = (e: OpEnvelope, c: Dot): boolean =>
  c.origin === e.origin && compareHlc(c.hlc, e.hlc) === 0;
export const modeOf = (w: World): CoversMode => ({
  noExtent: w.variant.noExtent,
  unflooredExempt: w.variant.unflooredExempt,
  firstStampBoundary: w.variant.firstStampBoundary,
});
export const relayCtx = (core: RelayCore): CoversCtx => ({
  extent: core.extent,
  preCutMax: core.preCutMax,
  admission: core.admission,
});
/** The client's covers context: its OWN record (generation fields + admission), never global history. */
export const repCtx = (rep: Replica): CoversCtx => ({
  extent: rep.gen.extent,
  preCutMax: rep.gen.preCutMax,
  admission: rep.admission,
});

export type RelayAnswer =
  | 'admitted'
  | 'duplicate'
  | 'order'
  | 'generation'
  | 'epoch-bump'
  | 'unknown-citation';

/**
 * Relay ingress: instance fence (D10), C5 duplicate/order, the epoch-bump gate, and — for REPLAYED
 * and RE-AUTHORED envelopes — the citation rule (D-b): the relay actually REFUSES, and the refusal
 * reaches the author as a `drop`, which lands in Conflict.
 */
export function toRelay(w: World, e: OpEnvelope, first = true): RelayAnswer {
  const r = w.relay;
  if (e.instance !== r.instance) {
    const sender = ownerOf(w, e.origin);
    if (sender && sender.instance !== r.instance) postWelcome(w, sender); // the refusal rehydrates (C7)
    return 'generation';
  }
  if (r.admission.admitted.has(keyOfEnv(e))) {
    acked(w, e);
    return 'duplicate';
  }
  const was = r.refused.get(keyOfEnv(e));
  if (was && !w.variant.forgetRefusals) {
    // Refused stays refused. D-b″: every resend is ANSWERED with the same `drop` (idempotent), so an
    // author that crashed before persisting its Conflict learns it now; n30 = the silent fast path
    if (!w.variant.silentRefusals) reply(w, e, was);
    return was === 'refused-epoch' ? 'epoch-bump' : 'unknown-citation';
  }
  const intent = w.envIntent.get(gkey(e));
  // statistics / classification ONLY: the admission path below never reads them
  const kind = w.replayed.has(gkey(e))
    ? 'replay'
    : intent?.reauthorOf
      ? 'reauthor'
      : 'fresh';
  if (intent?.reauthorOf) count(w, 'reauthorDelivered');
  if (e.version < maxOf(r.admission, e.origin)) {
    if (intent && first && !outcomeOf(w, intent.id).admitted)
      fail(w, 'T3-order', `${gkey(e)} (${intent.id}) dropped as out of order`);
    return 'order';
  }
  for (const op of e.ops) {
    if ((op.epoch ?? 0) > r.c.maxEpoch(op.path) && !w.canBump(e.writer)) {
      // every refusal of an author's own envelope reaches it and lands in Conflict (D-b, C7)
      freshRefused(w, e, kind, 'epoch-bump');
      if (ownerOf(w, e.origin)) drop(w, e, 'refused-epoch');
      return 'epoch-bump';
    }
  }
  // UNIFORM GATE: the specified covers rule on EVERY envelope (fresh, replayed, re-authored —
  // no wire discriminator); per cite, against the oracle over the relay's own generation view.
  // n40 restores r5's harness-only discrimination (fresh writes unverified)
  const view = relayOracleView(w);
  let refuse = false;
  // the ghost route at the relay (an accepted residual, "note only"): every refused cite names a dot THIS
  // generation admitted at or below its origin's preCutMax — a stale-stamped hole filler landed after
  // the cut (an A1 violator: one origin's stamps ran backwards). The two-regime rule reads the dot as
  // pre-cut and the frozen extent lacks it; the honest author lands a Conflict. The same residual the
  // engine check classes `D6-residual`; reached in the base sweep once budget cuts are frequent.
  let residualRoute = true;
  let genDots: Set<string> | undefined;
  for (const op of w.variant.ungatedFresh && kind === 'fresh' ? [] : e.ops) {
    for (const c of op.cites ?? []) {
      if (selfCite(e, c)) continue;
      const ok = admits(r.c, relayCtx(r), op.path, c, modeOf(w));
      const bad = !oCovered(view, op.path, c); // per cite AND per path
      if (bad) count(w, ok ? 'tripwireMiss' : 'tripwireCaught');
      if (bad && ok)
        fail(
          w,
          'tripwire',
          `${gkey(e)}: the relay admits uncovered cite ${c.origin}@${c.hlc.p}`,
        );
      if (!bad && !ok)
        fail(
          w,
          'D6-refusal',
          `${gkey(e)}: the relay refuses cite ${c.origin}@${c.hlc.p} its own generation holds`,
        );
      if (!ok) {
        refuse = true;
        genDots ??= generationDots(w, r.instance, r.admission.admitted);
        if (!genDots.has(`${c.origin}@${c.hlc.p}.${c.hlc.l}`))
          residualRoute = false;
      }
    }
  }
  count(w, `gate:${kind}`);
  if (refuse) {
    count(w, `gateRefused:${kind}`);
    if (kind !== 'replay' && w.envIntent.has(gkey(e)) && residualRoute) {
      count(w, 'freshRefusedResidual');
      fail(
        w,
        'D6-residual',
        `${gkey(e)} (${kind}) refused at the relay: it cites a dot this generation admitted below its origin's preCutMax (the ghost route)`,
      );
    } else {
      freshRefused(w, e, kind, 'unknown-citation');
    }
    drop(w, e, 'refused-cite');
    return 'unknown-citation';
  }
  if (kind !== 'fresh' && !w.canBump(e.writer)) {
    // Reach: an unauthorized replay admitted only because the seed carried a retained baseline
    const regs = r.c.checkpoint();
    const decided = e.ops.some((op) => {
      const reg = regs.find((x) => pathKey(x.path) === pathKey(op.path));
      return (
        (op.epoch ?? 0) >
        Math.max(0, ...(reg?.siblings ?? []).map((x) => x.epoch))
      );
    });
    if (decided) count(w, 'reachF4');
  }
  if (w.recovered) applyEntry(w.recovered, { kind: 'env', env: e }); // C8: the recovered twin keeps pace
  const entry: JournalEntry = { kind: 'env', env: e };
  applyEntry(r, entry);
  w.journal.push(entry);
  w.seqOf.set(gkey(e), w.journal.length);
  lAck(w.ledger, e);
  w.held.push({ origin: e.origin, hlc: e.hlc });
  if (compareHlc(e.hlc, w.maxHlc) > 0) w.maxHlc = e.hlc;
  if (intent) {
    const o = outcomeOf(w, intent.id);
    if (intent.reauthorOf) count(w, 'reauthorAdmitted');
    o.admitted += 1;
    if (o.admitted > 1)
      fail(
        w,
        'T3-double',
        `intent ${intent.id} admitted twice (latest ${gkey(e)})`,
      );
    if (o.conflicts || o.discarded)
      fail(w, 'T3', `intent ${intent.id} admitted after it was classified`);
  }
  acked(w, e);
  if (w.budget !== undefined) enforceBudget(w, w.budget); // bounded delay: never waits for a lull
  return 'admitted';
}

/**
 * D6′ STRENGTHENED: a relay refusal of an honest FRESH write (fresh or re-authored) is
 * unreachable. Under n42 (peer-held cites) it is reached and must still land in Conflict.
 */
export function freshRefused(
  w: World,
  e: OpEnvelope,
  kind: string,
  why: RelayAnswer,
): void {
  if (kind === 'replay' || !w.envIntent.has(gkey(e))) return;
  count(w, 'freshRefused');
  fail(w, 'D6-fresh', `${gkey(e)} (${kind}) refused at the relay (${why})`);
}

/** The relay's positive answer reaches the author (readiness only; D7 trims by receipts alone). */
export function acked(w: World, e: OpEnvelope): void {
  const o = ownerOf(w, e.origin);
  if (!o || o.instance !== e.instance) return;
  o.acked.add(keyOfEnv(e));
  declare(w, o); // the outbox may have emptied
}

/** D-b: the relay journals the refusal and replies `drop`; the author records a Conflict. */
export function drop(w: World, e: OpEnvelope, cause: ConflictCause): void {
  const row: JournalEntry = { kind: 'refuse', key: keyOfEnv(e), cause };
  applyEntry(w.relay, row);
  w.journal.push(row);
  if (w.recovered) applyEntry(w.recovered, row);
  count(w, 'relayRefusals');
  w.refused.add(gkey(e));
  reply(w, e, cause);
}
/**
 * The `drop` REPLY at the author (D-b, D-b″): the outbox entry becomes a Conflict and a
 * same-generation welcome is requested (the rehydrate retracts the optimistic local effect). A reply
 * for an envelope no longer in the outbox (already a Conflict) is a duplicate and changes nothing.
 */
export function reply(w: World, e: OpEnvelope, cause: ConflictCause): void {
  const rep = ownerOf(w, e.origin);
  if (!rep || w.variant.ignoreDrop) return;
  count(w, 'refusalReplies');
  const i = rep.tail.findIndex((t) => gkey(t.env) === gkey(e));
  if (i < 0) {
    count(w, 'refusalDuplicates'); // a duplicate of an already-refused envelope
    return;
  }
  const [t] = rep.tail.splice(i, 1);
  rep.unresolved.push({ entry: t, cause });
  classify(w, rep, t, 'conflicts');
  count(w, 'refusalConflicts');
  declare(w, rep); // a Conflict classified
  if (w.refused.has(gkey(e)) && rep.resendOwed) count(w, 'refusalRelearned'); // learned on resend after a crash
  // Rehydration is OWED (durable with the record) until a welcome with seq ≥ this one installs
  const seq = w.journal.length;
  (w.owedTruth.get(rep.id) as Map<string, number>).set(gkey(e), seq);
  if (!w.variant.noOwed)
    rep.rehydrateOwed = owedAfterRefusal(rep.rehydrateOwed, seq); // the model's own debt
  postWelcome(w, rep); // the refusal rehydrates: a same-generation welcome drops the refused op locally
}

/** Below-max delivery: every replica-side admission decision is the REAL `admitLocal`, checked against the harness C5. */
export function repAdmit(
  w: World,
  rep: Replica,
  e: OpEnvelope,
): ReturnType<typeof admitLocal> {
  const real = admitLocal(clientView(rep.admission, e.origin), e);
  const held = rep.admission.admitted.has(keyOfEnv(e));
  const mine = admit(rep.admission, e);
  if ((real === 'admitted') !== mine || (real === 'duplicate') !== held)
    fail(
      w,
      'admitLocal',
      `${rep.id}: admitLocal ${real}, C5 ${mine} (held ${held}) for ${gkey(e)}`,
    );
  return real;
}

/**
 * Replica ingress: a RELAY delta (sequenced: the relay admitted the envelope, the delivery carries
 * its seq) or a PEER copy (unsequenced: the relay has not admitted it). D10 fences any other
 * generation. Sequence knowledge (`maxSeq`, `seen`) advances on EVERY relay-delivered
 * envelope of this generation, ingested or deduplicated (n38: only when ingested — r5); a peer copy
 * is retained (`peerHeld`) until its relay echo arrives or it is fenced.
 */
export function toReplica(
  w: World,
  e: OpEnvelope,
  rep: Replica,
): 'ok' | 'dup' | 'future' | 'dead' {
  const seq = w.seqOf.get(gkey(e));
  const echoed = w.peerIngested.get(rep.id) as Set<string>;
  if (e.instance !== rep.instance && !w.variant.noReplicaFence) {
    count(w, 'fenced');
    return genOf(w, e.instance).index > genOf(w, rep.instance).index
      ? 'future'
      : 'dead';
  }
  const relayed = seq !== undefined && e.instance === rep.instance;
  const learnSeq = (): void => {
    rep.maxSeq = Math.max(rep.maxSeq, seq as number);
  };
  if (relayed) {
    // VERIFIER: the delivered history (the welcome-order property reads this, never the subject's state)
    (w.relayDelivered.get(rep.id) as Set<string>).add(gkey(e));
    if (rep.peerHeld.delete(gkey(e))) count(w, 'peerEchoed'); // the echo arrived: no longer held
    echoed.delete(gkey(e));
    if (!w.variant.dedupBeforeSeq) learnSeq();
  }
  const verdict = repAdmit(w, rep, e);
  if (verdict !== 'admitted' && !w.variant.noReplicaDedup) {
    if (relayed) count(w, 'echoDeduplicated');
    // The relay echo of an envelope the replica already holds (a peer copy) makes it relay-known
    if (relayed && rep.admission.admitted.has(keyOfEnv(e))) rep.rk.ingest(e);
    else if (relayed) {
      // below-max delivery (an oracle): a relay delivery the replica does not hold and refused — below its origin's
      // held maximum, so the feed broke per-origin order
      (w.gapLost.get(rep.id) as Map<string, number>).set(
        gkey(e),
        seq as number,
      );
      count(w, 'gapDeliveries');
      // the session's rule: a below-max relay delivery owes a snapshot at its seq
      if (verdict === 'below-max' && !w.variant.gapDrops) {
        rep.rehydrateOwed = owedAfterRefusal(rep.rehydrateOwed, seq as number);
        count(w, 'gapResync');
        postWelcome(w, rep);
      }
    }
    return 'dup';
  }
  if (e.instance !== rep.instance)
    fail(w, 'T2c', `${rep.id} on ${rep.instance} ingested ${gkey(e)}`);
  ingestApply(w, rep, e, false, relayed);
  if (relayed && w.variant.dedupBeforeSeq) learnSeq(); // n38: r5 — only an INGESTED delivery teaches seq
  if (seq === undefined && e.instance === rep.instance) {
    rep.peerHeld.set(gkey(e), e);
    echoed.add(gkey(e));
    count(w, 'peerCopies');
  }
  return 'ok';
}

/**
 * The relay posts a welcome MESSAGE from its own core: the cut's own welcome carries the seed, a
 * later one the current registers; both the record fields and admission / receipts as of `seq`.
 */
export function postWelcome(
  w: World,
  rep: Replica,
  seed?: readonly RegisterCheckpoint[],
): void {
  const g = genOf(w, w.relay.instance); // the relay's own persisted cut row (index, policy)
  rep.inbox.push({
    instance: g.instance,
    index: g.index,
    seq: w.journal.length,
    policy: g.policy,
    ...(seed ? { seed } : { registers: w.relay.c.checkpoint() }),
    extent: w.relay.extent,
    preCutMax: w.relay.preCutMax,
    admission: cloneAdmission(w.relay.admission),
    receipts: cloneReceipts(w.relay.receipts),
  });
}

/**
 * D-d: deliver one queued welcome. Accept iff its instance is newer in the chain, or the same
 * instance with seq ≥ the installed one; otherwise it is stale and ignored. Installation is ATOMIC
 * (registers + instance/seq/admission + outbox trim/rebase persist as one record); `crashAt`
 * crashes after stage 1 (registers), 2 (instance/admission) or 3 (outbox) — n18 persists per stage.
 */
export function deliverWelcome(
  w: World,
  rep: Replica,
  index: number,
  crashAt?: number,
): void {
  const [msg] = rep.inbox.splice(index, 1);
  if (!msg) return;
  // S3: the REAL client fence (the session's `welcomeVerdict`); n21 / n34 override its answer here
  const verdict = welcomeVerdict(
    {
      index: rep.gen.index,
      instance: rep.instance,
      seq: rep.seq,
      maxSeq: rep.maxSeq,
    },
    msg,
  );
  const newer = verdict === 'newer';
  // A rejected welcome while a rehydration is owed is RE-REQUESTED (hello without seq)
  const retry = (): void => {
    // r9: a restarted no-persist replica keeps asking until a welcome installs (one hello per burst)
    if (rep.rehydrateOwed === undefined && rep.installed) return;
    count(w, 'rehydrateRetries');
    postWelcome(w, rep);
  };
  if (verdict === 'stale' && !w.variant.acceptStale) {
    count(w, 'welcomeStale');
    return retry();
  }
  // a same-generation snapshot OLDER than traffic already ingested would replace it — ignored
  if (verdict === 'older-than-traffic' && !w.variant.acceptOlderSnapshot) {
    count(w, 'welcomeOlderThanTraffic');
    return retry();
  }
  const g = genOf(w, msg.instance); // VERIFIER only: the census record and the welcome-content check
  const regs = msg.seed ?? (msg.registers as readonly RegisterCheckpoint[]);
  if (msg.seed && pcanon(msg.seed) !== pcanon(g.seed))
    fail(
      w,
      'welcome',
      `${msg.instance} cut welcome carries a seed other than the cut's`,
    );
  if (
    extentCanon(msg.extent) !== extentCanon(g.extent) &&
    !w.variant.checkpointNoExtent
  )
    fail(
      w,
      'welcome',
      `${msg.instance} welcome carries an extent other than the cut's`,
    );
  if (!newer) {
    // D-b″: RESEND the outbox before own un-admitted writes are treated as live — a refused envelope
    // is answered again (`drop` ⇒ Conflict + rehydrate) instead of being re-applied as pending
    for (const t of rep.tail.filter(
      (x) =>
        x.instance === msg.instance &&
        !msg.admission.admitted.has(keyOfEnv(x.env)),
    ))
      if (rep.tail.includes(t)) toRelay(w, t.env);
  }
  // stage 1: registers; own writes of that generation the welcome has NOT admitted stay applied
  // locally. Re-applying an ADMITTED one over a collected welcome would resurrect evidence the relay
  // collected (C5 at installation; n26)
  const own = rep.tail.filter(
    (t) =>
      t.instance === msg.instance &&
      (w.variant.reapplyAdmitted ||
        !msg.admission.admitted.has(keyOfEnv(t.env))),
  );
  rep.u = foldOf(rep.cfg, rep.origin);
  rep.u.load(regs);
  rep.c = foldOf(rep.cfg, rep.origin);
  rep.c.load(regs);
  rep.rk = foldOf(rep.cfg, rep.origin);
  rep.rk.load(regs);
  rep.cov = storeOf(regs);
  rep.applied = new Map(); // a new fold lifetime: the application store rehydrates from the welcome
  for (const t of own) ingestApply(w, rep, t.env, true);
  if (w.variant.nonAtomicInstall) persist(w, rep);
  if (crashAt === 1) return reload(w, rep);
  // stage 2: instance, seq, admission evidence (the extent and preCutMax are bound to the instance)
  const wasRebase = !!rep.rebase;
  rep.instance = msg.instance;
  rep.seq = msg.seq;
  rep.gen = {
    index: msg.index,
    policy: msg.policy,
    extent: msg.extent,
    preCutMax: msg.preCutMax,
  };
  rep.admission = cloneAdmission(msg.admission);
  for (const t of own) repAdmit(w, rep, t.env);
  // Peer-held envelopes of this generation the snapshot has not admitted are RE-INGESTED
  // through the same ingress (idempotent); those of another generation are fenced and dropped. The
  // ingress's C5 rule refuses one below its origin's admitted maximum: under A1 (per-origin FIFO) the
  // relay admitted a later version of that origin and not this one, i.e. refused it — dropped too
  for (const [k, e] of [...rep.peerHeld]) {
    if (e.instance !== msg.instance) {
      rep.peerHeld.delete(k);
      continue;
    }
    if (rep.admission.admitted.has(keyOfEnv(e)) || w.variant.noPeerRetain)
      continue;
    if (repAdmit(w, rep, e) !== 'admitted') {
      rep.peerHeld.delete(k);
      count(w, 'peerOrderDropped');
      continue;
    }
    ingestApply(w, rep, e, false);
    count(w, 'peerReingested');
    if (w.refused.has(k)) count(w, 'peerRefusedRetained'); // a refusal its holder cannot learn (residual)
  }
  if (w.variant.nonAtomicInstall) persist(w, rep);
  if (crashAt === 2) return reload(w, rep);
  // stage 3: a newer generation trims the outbox by the receipt chain and applies the tail policy
  if (newer) {
    if (wasRebase) count(w, 'cutDuringReplay');
    // S3: the REAL trim (the session's `trimByReceipts`: version order, exact
    // membership of the version in the UNION over every instance of its origin's receipts); the
    // harness keeps only the hole count and the n2 / n45 variants and the by-maximum pin
    const prior = [...rep.tail, ...(rep.rebase?.remaining ?? [])].filter(
      (t) => t.instance !== msg.instance,
    );
    const real = w.variant.trimPerInstance
      ? trimPerInstance(prior, msg.receipts)
      : trimByReceipts(
          prior,
          w.variant.noReceipts ? {} : receiptsWire(msg.receipts),
        );
    // A version held by ANY instance of its origin's receipts was admitted
    const heldAnywhere = (t: TailEntry): boolean =>
      !w.variant.noReceipts &&
      [...(msg.receipts.get(t.env.origin)?.values() ?? [])].some((x) =>
        x.versions.has(t.version),
      );
    // causal replay order: the replay runs in the order the REAL trim returns (never re-sorted here)
    const pending = [...real.trimmed, ...real.keep];
    const trimmedByReal = new Set(real.trimmed);
    rep.tail = rep.tail.filter((t) => t.instance === msg.instance);
    const keep: TailEntry[] = [];
    for (const t of pending) {
      const rc = w.variant.noReceipts
        ? undefined
        : msg.receipts.get(t.env.origin)?.get(t.instance);
      if (
        rc &&
        t.version <= rc.through &&
        !rc.versions.has(t.version) &&
        !heldAnywhere(t)
      ) {
        count(w, 'holesBelowThrough');
        if (w.variant.trimByMax)
          fail(
            w,
            'D7-hole',
            `${gkey(t.env)} (${t.intent.id}) trimmed by admittedThrough ${rc.through} but never admitted: LOST`,
          );
      }
      if (
        trimmedByReal.has(t) ||
        (!!rc && !!w.variant.trimByMax && t.version <= rc.through)
      ) {
        rep.pending.push({ id: t.intent.id, kind: 'trimmed' });
        count(w, 'trimmed');
        continue;
      }
      keep.push(t);
    }
    // `T3-recrash` (an r9 finding, closed by the receipt-union trim; ASSERTED since r9.1): an entry the receipt trim
    // KEEPS although its intent was already admitted — its replay reached the wire before a crash
    // lost the replayed outbox entry, was admitted under the replay's generation, and the record
    // still holds the ORIGINAL entry of an earlier generation. The detector stays as a counter
    // (`recrashKept`); under the real trim it is empty, under n45 it is the first line to fire
    for (const t of keep) {
      if (!outcomeOf(w, t.intent.id).admitted || w.variant.noReceipts) continue;
      // exactly this path: the receipt chain names the SAME (origin, version) under a later instance
      const other = [...(msg.receipts.get(t.env.origin) ?? [])].some(
        ([i, x]) => i !== t.instance && x.versions.has(t.version),
      );
      if (!other) continue;
      count(w, 'recrashKept');
      fail(
        w,
        'T3-recrash',
        `${rep.id} installs ${msg.instance} and keeps ${gkey(t.env)} (${t.intent.id}) though the intent was admitted: receipts ${receiptsCanon(msg.receipts)}`,
      );
    }
    const leaked = keep.filter((t) => g.censusPending?.has(t.intent.id));
    for (const t of leaked) w.leaked.add(t.intent.id);
    count(w, 'censusLeaked', leaked.length);
    if (leaked.length)
      fail(
        w,
        'consensus',
        `${rep.id} was ready at ${g.instance} yet replays ${leaked.map((t) => t.intent.id)}`,
      );
    if (msg.policy === 'discard') {
      for (const t of keep) classify(w, rep, t, 'discarded');
      rep.rebase = undefined;
    } else {
      rep.rebase = keep.length ? { remaining: keep } : undefined;
      const dots = new Set(keep.map((t) => dotKey(t.env.origin, t.env.hlc)));
      for (const t of keep)
        for (const op of t.env.ops)
          for (const c of op.cites ?? [])
            if (c.origin !== t.env.origin && dots.has(dotKey(c.origin, c.hlc)))
              count(w, 'replayCrossCites');
    }
    rep.pressed = false;
  }
  if (crashAt === 3) {
    if (w.variant.nonAtomicInstall) persist(w, rep);
    return reload(w, rep);
  }
  // D3″ client half: floors = own retained siblings' epochs ∪ own re-applied writes' epochs
  const want = new Map<string, number>();
  const up = (k: string, e: number) =>
    e > 0 && want.set(k, Math.max(want.get(k) ?? 0, e));
  for (const r of regs)
    for (const s of r.siblings)
      if (s.origin === rep.origin) up(pathKey(r.path), s.epoch);
  for (const t of own)
    for (const op of t.env.ops) up(pathKey(op.path), op.epoch ?? 0);
  const have = new Map(
    rep.u.emissionFloors().map((f) => [pathKey(f.path), f.epoch]),
  );
  if (JSON.stringify([...want].sort()) !== JSON.stringify([...have].sort()))
    fail(
      w,
      'T2b',
      `${rep.id} floors ${JSON.stringify([...have])} vs ${JSON.stringify([...want])}`,
    );
  count(w, newer ? 'installNewer' : 'installSame');
  if (!rep.installed) count(w, 'installAfterRestart');
  rep.installed = true;
  rep.resendOwed = false;
  if (newer) {
    rep.maxSeq = 0;
  }
  // Against the DELIVERED history (a verifier record, never the subject's state): every
  // relay-delivered envelope of this generation — ingested or deduplicated — survives the install
  const lost = [...(w.relayDelivered.get(rep.id) as Set<string>)]
    .filter((g) => g.startsWith(`${msg.instance}:`))
    .map((g) => g.slice(msg.instance.length + 1))
    .filter((k) => !rep.admission.admitted.has(k));
  if (lost.length)
    fail(
      w,
      'welcome-order',
      `${rep.id} installed ${msg.instance}@${msg.seq} and lost ingested ${lost}`,
    );
  // Against the delivered history (verifier record): a peer copy not yet echoed survives the install
  const peers = w.peerIngested.get(rep.id) as Set<string>;
  for (const g of [...peers]) {
    if (!g.startsWith(`${msg.instance}:`)) {
      if (newer) peers.delete(g); // fenced with its generation
      continue;
    }
    const k = g.slice(msg.instance.length + 1);
    const [origin, version] = k.split('#');
    const skipped = maxOf(msg.admission, origin) > Number(version); // the relay admitted past it: refused
    if (!rep.admission.admitted.has(k) && !skipped)
      fail(
        w,
        'peer-retain',
        `${rep.id} installed ${msg.instance}@${msg.seq} and lost peer copy ${g}`,
      );
  }
  // D-b″ holds within a generation: once the relay has cut, the old generation's refusals are gone
  // and the envelope's fate is its replay (the across-cut ghost route, reported as `refusalAcrossCut`)
  for (const t of own) {
    if (!w.refused.has(gkey(t.env))) continue;
    if (w.relay.instance !== msg.instance) count(w, 'refusalAcrossCut');
    else
      fail(
        w,
        'D6-drop',
        `${rep.id} re-applied refused ${gkey(t.env)} as a pending own write`,
      );
  }
  // An installed welcome at or past the owed refusal completes the rehydration
  const wasOwed = rep.rehydrateOwed;
  rep.rehydrateOwed = owedAfterInstall(rep.rehydrateOwed, msg.seq); // the model's own debt
  if (wasOwed !== undefined && rep.rehydrateOwed === undefined)
    count(w, 'rehydrateCompleted');
  // an install BELOW the owed seq does not complete
  // the rehydration — the client asks for a snapshot again
  if (rep.rehydrateOwed !== undefined && msg.seq < rep.rehydrateOwed) {
    count(w, 'owedReasked');
    postWelcome(w, rep);
  }
  const owed = w.owedTruth.get(rep.id) as Map<string, number>;
  for (const [g, q] of [...owed]) if (msg.seq >= q) owed.delete(g);
  // The welcome's admission set tells the client which own envelopes the relay admitted
  if (newer) rep.acked = new Set();
  for (const t of rep.tail)
    if (
      t.instance === msg.instance &&
      msg.admission.admitted.has(keyOfEnv(t.env))
    )
      rep.acked.add(keyOfEnv(t.env));
  declare(w, rep);
  persist(w, rep);
}

/** Pins: the relay posts the current welcome and it is installed at once. */
export function learn(w: World, rep: Replica): void {
  if (rep.installed && rep.instance === w.relay.instance && !rep.inbox.length)
    return;
  postWelcome(w, rep);
  deliverWelcome(w, rep, rep.inbox.length - 1);
}

// ─── replay (D5′), resolution (D6′), the cut (D2/D4′), consensus (D-c) ───────

/**
 * One D5′ decision, one ENVELOPE per call (D-e), in version order (D9). The procedure runs the
 * specified `admits` over the replica's compacted fold (the REAL `RegisterStore.covers`); the oracle
 * reads only its own records. Stages, each a crash point: 1 dequeue, 2 outbox (wire), 3 local
 * ingest, 4 classification. The record persists at the end of the driver step (atomic); n19
 * persists after every stage.
 */
export function replayStep(w: World, rep: Replica, crashAt?: number): void {
  replayOne(w, rep, crashAt);
  declare(w, rep); // the replay may have finished
}
export function replayOne(w: World, rep: Replica, crashAt?: number): void {
  const rb = rep.rebase;
  if (!rb) return;
  if (!rep.installed) {
    count(w, 'replayWaitsForInstall'); // r9: after a no-persist restart, D9 = install first
    return;
  }
  const stage = (k: number): boolean => {
    if (w.variant.nonAtomicReplay) persist(w, rep);
    if (crashAt !== k) return false;
    reload(w, rep);
    return true;
  };
  const t = rb.remaining.shift() as TailEntry;
  if (!rb.remaining.length) rep.rebase = undefined;
  if (stage(1)) return;
  const env: OpEnvelope = { ...t.env, instance: rep.instance }; // verbatim: same ops, dots, version
  const st = rep.cov; // P-2: the maintained client store
  const ctx = repCtx(rep);
  // P-2 equivalence: the maintained store answers `admits` exactly as the C fold's registers would
  const viaFold = storeOf(rep.c.checkpoint());
  for (const op of env.ops)
    for (const c of op.cites ?? [])
      if (admits(st, ctx, op.path, c) !== admits(viaFold, ctx, op.path, c))
        fail(
          w,
          'compaction',
          `${rep.id}: client covers store and C fold disagree on ${c.origin}@${c.hlc.p}`,
        );
  // S3: the REAL client pre-check (the session's `uncoveredCites` over the maintained store)
  const covered = clientCovered(st, ctx, env, modeOf(w));
  // reach counters: a cite held ONLY by the frozen extent; a pre-cut cite of a dropped dot
  // whose origin wrote again at the path in this generation
  const g = genOf(w, rep.instance);
  for (const op of env.ops) {
    for (const c of op.cites ?? []) {
      if (selfCite(env, c)) continue;
      const pre = g.preCutMax[c.origin];
      const isPre = !!pre && compareHlc(c.hlc, pre) <= 0;
      if (isPre && admits(st, ctx, op.path, c) && !st.covers(op.path, c))
        count(w, 'reachF2a');
      if (isPre && !admits(st, ctx, op.path, c) && st.covers(op.path, c))
        count(w, 'reachF7');
    }
  }
  const verdict = oracleDecide(oracleView(w, rep), env);
  if ((covered ? 'apply' : 'conflict') !== verdict) {
    fail(
      w,
      covered ? 'T2a' : 'T2a-gc',
      `${t.intent.id} ${gkey(env)}: procedure ${covered ? 'apply' : 'conflict'}, oracle ${verdict}; cites ${JSON.stringify(env.ops.map((o) => [o.path, o.cites]))}`,
    );
  }
  if (!covered && !w.variant.noPrecheck) {
    // causal replay order (an oracle): the replay order extends the cite relation inside the tail — an
    // uncovered cite never names an entry still queued behind this one in the same replay
    const later = new Set(
      rb.remaining.map((x) => dotKey(x.env.origin, x.env.hlc)),
    );
    for (const c of oUncovered(oracleView(w, rep), env))
      if (later.has(dotKey(c.origin, c.hlc)))
        fail(
          w,
          'replay-order',
          `${rep.id} classifies ${gkey(env)} uncovered before the cited ${c.origin}@${c.hlc.p}.${c.hlc.l} replays`,
        );
  }
  const authorized = !t.intent.bump || w.canBump(rep.id); // a revoked bump is surfaced
  if ((!covered && !w.variant.noPrecheck) || !authorized) {
    rep.unresolved.push({
      entry: t,
      cause: authorized ? 'uncovered' : 'unauthorized',
    });
    if (stage(2)) return;
    classify(w, rep, t, 'conflicts');
    stage(4);
    return;
  }
  engineCheck(w, rep, env, 'replay');
  wireCheck(w, env);
  // stage 2: outbox + wire
  rep.tail.push({
    intent: t.intent,
    instance: env.instance,
    version: env.version,
    env,
  });
  w.envs.set(gkey(env), env);
  w.envIntent.set(gkey(env), t.intent);
  w.replayed.add(gkey(env));
  if (!w.authored.has(env.origin)) w.authored.set(env.origin, []);
  (w.authored.get(env.origin) as OpEnvelope[]).push(env);
  for (const op of env.ops)
    w.dots.push({
      instance: env.instance,
      path: op.path,
      dot: { origin: env.origin, hlc: env.hlc },
    });
  if (stage(2)) return;
  // stage 3: local ingest
  repAdmit(w, rep, env);
  ingestApply(w, rep, env, true);
  if (stage(3)) return;
  count(w, 'applied');
  stage(4);
}

/** D6′: resolve one conflict — discard, or write the raw LIST again as a NEW op (re-author). */
export function resolve(w: World, rep: Replica, reauthor: boolean): void {
  if (rep.rebase && !w.variant.authorDuringRebase) return; // fresh emission only after the replay (D9)
  const c = rep.unresolved.shift();
  if (!c) return;
  if (!reauthor) {
    count(w, 'discardedByUser');
    return;
  }
  const bump = c.entry.intent.bump && w.canBump(rep.id);
  if (
    author(w, rep.id, c.entry.intent.raws, {
      bump,
      reauthorOf: c.entry.intent.id,
    })
  )
    count(w, 'reauthored');
}

/**
 * T3: every undischarged acknowledged op is retained with full identity in `store`
 * and LIVE there unless a current mark requires its suppression, and every acknowledged cite
 * of this generation SUPPRESSES what it cites; a dot cited in an earlier generation never
 * comes back live (`T3-resurrect`; the ghost is outside A1).
 */
export function ledgerCheck(w: World, store: Store, label: string): void {
  const regs = store.checkpoint();
  const missing = lMissing(w.ledger, regs);
  if (missing.length)
    fail(
      w,
      'ledger',
      `${label}: ${missing.length} acked op(s) lost, ${missing[0]}`,
    );
  if (!w.variant.r7Ledger) {
    const hidden = lHiddenRecs(w.ledger, regs);
    count(w, 'hiddenJustified', hidden.filter((x) => x.justified).length);
    const bad = hidden.filter((x) => !x.justified);
    if (bad.length) fail(w, 'ledger', `${label}: ${bad.length} ${bad[0].why}`);
  }
  const live = lSuppress(w.ledger.marks, regs);
  if (live.length)
    fail(
      w,
      'ledger',
      `${label}: ${live.length} acked supersession(s) lost, ${live[0]}`,
    );
  const back = lSuppress(w.ledger.oldMarks, regs, (o) => o === 'G');
  for (const line of back) fail(w, 'T3-resurrect', `${label}: ${line}`);
  count(w, 'ledgerChecks');
}

/** The cut (D2, atomic at a journal boundary): seed per D4′/D-a′ (reaper, consensus) or minted. */
export function cut(
  w: World,
  reason: Reason,
  policy: Policy,
  source?: readonly RegisterCheckpoint[],
  census?: readonly Replica[],
): Gen {
  const keeps = reason === 'reaper' || reason === 'consensus';
  ledgerCheck(w, w.relay.c, 'before the cut');
  // n43b: AFTER the last check, hide the newest acked (non-instance origin) live `set` on both twins
  let hid: { path: readonly Key[]; dot: Dot } | undefined;
  if (w.variant.excessWatermarkAtCut && keeps) {
    for (const r of w.relay.c.checkpoint()) {
      if (!r.path.length) continue;
      for (const x of w.relay.c.siblings(r.path))
        if (
          x.kind === 'set' &&
          !genInstance(w, x.origin) &&
          (!hid || compareHlc(x.hlc, hid.dot.hlc) > 0)
        )
          hid = { path: r.path, dot: { origin: x.origin, hlc: x.hlc } };
    }
    if (hid) {
      excessWater(
        [w.relay.u, w.relay.c],
        hid.path,
        hid.dot.origin,
        hid.dot.hlc,
      );
      count(w, 'excessAtCut');
    }
  }
  // n43c: at the same point, REMOVE the newest acked (non-instance) live `set`'s register
  let gone: { path: readonly Key[]; dot: Dot } | undefined;
  if (w.variant.dropRegisterAtCut && keeps) {
    for (const r of w.relay.c.checkpoint()) {
      if (!r.path.length) continue;
      for (const x of w.relay.c.siblings(r.path))
        if (
          x.kind === 'set' &&
          !genInstance(w, x.origin) &&
          (!gone || compareHlc(x.hlc, gone.dot.hlc) > 0)
        )
          gone = { path: r.path, dot: { origin: x.origin, hlc: x.hlc } };
    }
    if (gone) {
      dropRegister([w.relay.u, w.relay.c], gone.path);
      count(w, 'dropAtCut');
    }
  }
  const pre = w.relay.c.checkpoint();
  if (
    pcanon(materializeRegs(w.relay.u.checkpoint())) !==
    pcanon(materializeRegs(pre))
  )
    fail(w, 'compaction', `relay twins materialize differently at the cut`);
  const src = source ?? pre;
  const index = w.gens.length;
  const instance = `g${index}`;
  let seed: RegisterCheckpoint[];
  if (keeps) seed = reaperSeed(src, w.variant);
  else {
    w.maxHlc = { p: w.maxHlc.p, l: w.maxHlc.l + 1 }; // a minted dot above every admitted stamp
    seed = mintedSeed(materializeRegs(src), instance, w.maxHlc);
  }
  if (keeps) {
    for (const m of oStructural(src, seed))
      fail(w, 'T1', `${instance} (${reason}): ${m}`);
    // reach: registers each D-a′ clause decides (kept multi-live; clear-only dropped though contained)
    const st = createRegisterStore();
    st.load(src);
    const all = liveRegs(src, st);
    const ruled = keepRule(all);
    const noMulti = keepRule(all, { dropMultiLive: true });
    const clearMasks = keepRule(all, { clearMasks: true });
    for (const x of all) {
      if (ruled(x) && !noMulti(x)) count(w, 'keptMultiLive');
      if (!ruled(x) && clearMasks(x)) count(w, 'droppedClearMasked');
    }
  }
  // r9 POSITIONAL ARRAYS: the path-closure lemmas over the REAL fold (L1 closed, L2 protection), the
  // explicit `positional` policy (n44: a non-closed ancestor merge) and the no-policy default alike
  const posCfg: FoldCfg = w.variant.ancestorMerge ? 'ancestor' : 'positional';
  const idxMode = keeps && oIndexMode(src);
  if (keeps) {
    for (const mode of [
      w.variant.ancestorMerge ? 'ancestor' : 'policy',
      'default',
    ] as const) {
      const v = oPositional(src, mode);
      for (const m of v.violations)
        fail(w, 'positional-closure', `${instance} (${reason}): ${m}`);
      if (mode === 'default') continue;
      count(w, 'posArrayRegisters', v.arrays);
      count(w, 'posFolds', v.folds);
      count(w, 'posSynth', v.synth);
    }
    count(w, idxMode ? 'cutsIndexMode' : 'cutsUnitMode');
    if (
      !idxMode &&
      src.some((r) =>
        oLive(r).some((x) => x.kind === 'set' && Array.isArray(x.value)),
      )
    )
      count(w, 'cutsUnitArrays');
  }
  for (const cfg of keeps ? [...FOLD_CFGS, posCfg] : (['default'] as const)) {
    const before = pcanon(materializeRegs(src, cfg));
    const after = pcanon(materializeRegs(seed, cfg));
    if (before !== after) {
      // Under `preserve`, concurrent live tombstones of a set-free register render as a conflict
      // VALUE; a departure the specified multi-live clause repairs exactly is classed `T1-preserve` (n28).
      // Any other departure under a SYNTHESIZING fold is the declared residual: reported only.
      const residual = RESIDUAL_CFGS.includes(cfg);
      const f8 =
        keeps &&
        cfg === 'preserve' &&
        !!w.variant.dropMultiLive &&
        pcanon(
          materializeRegs(
            reaperSeed(src, { ...w.variant, dropMultiLive: false }),
            cfg,
          ),
        ) === before;
      // r9: a departure under the positional fold is `T1-positional` (ASSERTED) when no register sits
      // below an array; with INDEX-mode registers (out of the domain: arrays are UNIT values) it is
      // the reported contrast `T1-index`. The no-policy default (also positional on arrays) stays
      // `T1-diff`, asserted everywhere.
      const pos = cfg === posCfg;
      fail(
        w,
        f8
          ? 'T1-preserve'
          : residual
            ? 'T1-residual'
            : pos
              ? idxMode
                ? 'T1-index'
                : 'T1-positional'
              : 'T1-diff',
        `${instance} (${reason}, ${cfg} fold): source ${before} vs seed ${after}`,
      );
    }
  }
  const seedDots = seed.flatMap((r) =>
    r.siblings.map((s) => ({ origin: s.origin, hlc: s.hlc })),
  );
  const preCutMax: Record<string, Hlc> = { ...w.relay.everMax };
  for (const d of seedDots) raise(preCutMax, d.origin, d.hlc);
  const oPre = oPreCutMax([...w.held, ...seedDots]);
  const implPre = Object.keys(preCutMax)
    .sort()
    .map((o) => [o, preCutMax[o]]);
  const oraPre = [...oPre.keys()].sort().map((o) => [o, oPre.get(o)]);
  if (JSON.stringify(implPre) !== JSON.stringify(oraPre))
    fail(
      w,
      'precut',
      `${instance}: relay preCutMax ${JSON.stringify(implPre)} vs oracle ${JSON.stringify(oraPre)}`,
    );
  const gen: Gen = {
    index,
    instance,
    reason,
    policy,
    source: src,
    seed,
    extent: seedExtent(seed),
    preCutMax,
    oPreCutMax: oPre,
    census: census ? new Set(census.map((r) => r.id)) : undefined,
    censusPending: census
      ? new Set(census.flatMap((r) => r.tail.map((t) => t.intent.id)))
      : undefined,
  };
  w.gens.push(gen);
  const entry: JournalEntry = { kind: 'cut', gen };
  // Retention over the captured source right before any discharge (a loss after the last check)
  if (!w.variant.r7Ledger) {
    const lost = lMissing(w.ledger, pre);
    if (lost.length)
      fail(
        w,
        'ledger',
        `cut source ${instance} (${reason}): ${lost.length} acked op(s) lost, ${lost[0]}`,
      );
  }
  // a reaper cut drops exactly what D-a′ drops from the relay's store — never a hidden, absent or
  // altered acked effect
  for (const m of lCut(w.ledger, pre, !keeps, w.variant.r7Ledger))
    fail(w, 'ledger-discharge', `${instance} (${reason}): ${m}`);
  const h = hid;
  if (h) {
    const at = seed.find((r) => pathKey(r.path) === pathKey(h.path));
    if (!at?.siblings.some((x) => dotEq(x, h.dot))) count(w, 'excessSeedOmits'); // n43b: the loss being caught — the seed omits the hidden value
    // the discriminating case: D-a′ DROPS the register (the r7 ledger discharged it silently); a KEPT register
    // loses the sibling from the seed and the r7 retention check already named it after the cut
    count(w, oKept(src).has(oPathKey(h.path)) ? 'excessKept' : 'excessDropped');
  }
  const d = gone;
  if (d) {
    const at = seed.find((r) => pathKey(r.path) === pathKey(d.path));
    if (!at?.siblings.some((x) => dotEq(x, d.dot))) count(w, 'dropSeedOmits'); // n43c: the loss being caught
  }
  applyEntry(w.relay, entry);
  w.journal.push(entry);
  if (w.recovered) applyEntry(w.recovered, entry);
  ledgerCheck(w, w.relay.c, `after cut ${instance}`);
  if (w.recovered)
    ledgerCheck(w, w.recovered.stores[0], `recovered, after cut ${instance}`);
  w.held.push(...seedDots);
  for (const r of seed)
    for (const s of r.siblings)
      w.dots.push({
        instance,
        path: r.path,
        dot: { origin: s.origin, hlc: s.hlc },
      });
  w.declared.clear(); // the relay resets every declaration
  for (const rep of w.replicas.values()) {
    rep.pressed = false; // a new generation starts with nobody pressed
    postWelcome(w, rep, seed); // the cut's own welcome carries the immutable seed
  }
  count(w, `cut:${reason}`);
  return gen;
}

/**
 * D-c consensus as a READY STATE: readiness is CLIENT-DECLARED. A client's honest value is
 * pressed ∧ connected ∧ no replay running ∧ every own outbox envelope KNOWN admitted (its `acked`);
 * it re-sends `compact { ready }` (with its instance) whenever that value changes — press/unpress,
 * outbox fills/empties, a Conflict classified, an installation, a restart. The relay's predicate
 * reads ONLY the declarations: every connected member declared ready in the relay's instance.
 * Safety never depends on it: a false `ready` only means that member's tail replays under D5′ (n39).
 */
export const readyValue = (w: World, rep: Replica): boolean =>
  // S3: the REAL client readiness (the session's); an own envelope known admitted is not outstanding
  clientReadyValue({
    pressed: rep.pressed,
    connected: rep.connected,
    replaying: !!rep.rebase,
    outstanding:
      !!w.variant.dishonestReady && rep.id === 'C'
        ? 0 // n39: declares ready with a tail
        : rep.tail.filter(
            (t) =>
              !(t.instance === rep.instance && rep.acked.has(keyOfEnv(t.env))),
          ).length,
  });
/** Send the client's ready flag if it changed (synchronous message; a disconnected member has none). */
export function declare(w: World, rep: Replica): void {
  if (!rep.connected) {
    w.declared.delete(rep.id);
    return;
  }
  const ready = readyValue(w, rep);
  const cur = w.declared.get(rep.id);
  if (cur && cur.ready === ready && cur.instance === rep.instance) return;
  w.declared.set(rep.id, { ready, instance: rep.instance });
  count(w, 'declarations');
}
export function consensusCheck(w: World): Gen | null {
  const members = [...w.replicas.values()].filter((r) => r.connected);
  const ready = (m: Replica): boolean => {
    const d = w.declared.get(m.id);
    return !!d && d.ready && d.instance === w.relay.instance;
  };
  if (!members.length || !members.every(ready)) return null;
  return cut(w, 'consensus', 'replay', undefined, members);
}

// ─── observation (every step) ────────────────────────────────────────────────

export const OBSERVED_PATHS: readonly (readonly Key[])[] = [
  [],
  ...PATHS,
  ...ARRAY_PATHS,
];
export const stampOf = (fold: Fold): unknown =>
  [...PATHS, ...ARRAY_PATHS].map((path) =>
    fold.stamp([{ kind: 'set', path, next: 0 }]).map((op) => ({
      cites: op.cites,
      epoch: op.epoch,
      kind: op.kind,
      path: op.path,
    })),
  );

/**
 * All lone tombstones: a register whose only retained sibling is a tombstone — a `delete` or a
 * `clear` — and that keeps no mark. A lone `clear` is what a dead branch leaves at every path it
 * once held (Scotland: 11,096 of 12,395 registers); nothing but a cut reclaims it, so D11 counts it.
 */
export const loneTombstones = (s: Store): RegisterCheckpoint[] =>
  s
    .checkpoint()
    .filter(
      (r) =>
        r.siblings.length === 1 &&
        r.siblings[0].kind !== 'set' &&
        !Object.keys(r.water).length,
    );
/**
 * D11 counts DROPPABLE lone tombstones only, by the D-a′ keep rule the seed builder runs (no fold,
 * no materializer). For a lone tombstone (one live delete or clear) the multi-live clause is
 * vacuous; the containment clause applies to a delete, never to a clear (a clear masks nothing).
 */
export function droppableTombstonesScan(s: Store): number {
  const all: LiveReg[] = s
    .checkpoint()
    .map((r) => ({ path: r.path, live: s.siblings(r.path) }));
  const keep = keepRule(all);
  return loneTombstones(s).filter(
    (t) => !keep({ path: t.path, live: s.siblings(t.path) }),
  ).length;
}
/** S2: the real store's MAINTAINED count (P-4); the full scan above is its oracle (class `count`). */
export const droppableTombstones = (s: Store): number =>
  s.droppableTombstones();

export function observe(w: World): void {
  const relay = w.relay;
  for (const r of w.replicas.values()) {
    recordCheck(w, r);
    const mu = pcanon(r.u.materialize());
    if (mu !== pcanon(r.c.materialize()))
      fail(w, 'compaction', `${r.id} materializes differently between twins`);
    if (JSON.stringify(stampOf(r.u)) !== JSON.stringify(stampOf(r.c)))
      fail(w, 'compaction', `${r.id} stamps differ between twins`);
    if (
      pcanon(materializeRegs(r.u.checkpoint(), r.cfg)) !==
      pcanon(materializeRegs(r.c.checkpoint(), r.cfg))
    )
      fail(w, 'compaction', `joiner from ${r.id} differs`);
    // same op set ⇒ same state, per generation (an other-generation op ingested anywhere breaks it);
    // r9: a restarted no-persist replica holds no view until a welcome installs (its app is loading)
    const ref = foldOf(r.cfg);
    ref.load(genOf(w, r.instance).seed);
    for (const k of [...r.admission.admitted].sort()) {
      const e = w.envs.get(`${r.instance}:${k}`);
      if (e) ref.ingest(e);
    }
    const mr = pcanon(ref.materialize());
    if (mr !== mu && r.installed)
      fail(
        w,
        'converge',
        `${r.id} on ${r.instance} materializes ${mu}, its generation's op set gives ${mr}`,
      );
    // below-max delivery (an oracle): a relay delivery the replica refused below its origin's maximum is either
    // held by now, fenced with its generation, or a snapshot is owed that will repair the view
    const gaps = w.gapLost.get(r.id) as Map<string, number>;
    for (const [g, q] of [...gaps]) {
      if (
        !g.startsWith(`${r.instance}:`) ||
        r.admission.admitted.has(g.slice(r.instance.length + 1))
      ) {
        gaps.delete(g);
        continue;
      }
      if (r.installed && r.rehydrateOwed === undefined)
        fail(
          w,
          'gap',
          `${r.id} lost relay delivery ${g} (seq ${q}); no snapshot owed`,
        );
    }
    // a refused envelope may sit in an outbox only between a crash and the next resend (D-b″)
    for (const t of r.tail)
      if (
        !r.resendOwed &&
        t.instance === relay.instance &&
        w.refused.has(gkey(t.env))
      )
        fail(
          w,
          'D6-drop',
          `${r.id} still holds refused ${gkey(t.env)} in its outbox`,
        );
    // An honest client's declaration is its current ready value (every change was re-sent)
    if (r.connected && !(w.variant.dishonestReady && r.id === 'C')) {
      const d = w.declared.get(r.id);
      if (!!d?.ready !== readyValue(w, r) || (d && d.instance !== r.instance))
        fail(
          w,
          'census-flag',
          `${r.id} declared ${JSON.stringify(d)}, its ready value is ${readyValue(w, r)}`,
        );
    }
    // D6-visible: once no rehydration is owed for it, no OWN refused envelope is in the
    // replica's view (the op set its materialization equals, `converge`) — compared against the
    // relay's refusals of that generation, never the client's flag
    // (within a generation, like D-b″: once the relay has cut, the refusal is gone and the envelope's
    // fate is its replay — the accepted across-cut ghost route)
    const owed = w.owedTruth.get(r.id) as Map<string, number>;
    for (const k of r.admission.admitted) {
      const g = `${r.instance}:${k}`;
      if (!w.refused.has(g) || owed.has(g) || relay.instance !== r.instance)
        continue;
      if (ownerOf(w, k.split('#')[0])?.id !== r.id) continue; // a third party's copy
      fail(
        w,
        'D6-visible',
        `${r.id} still materializes its refused ${g} with no rehydration owed`,
      );
    }
  }
  // D3″: maxEpoch = seed baselines + retained epochs ∪ the generation's admitted ops, exactly
  const gen = genOf(w, relay.instance);
  for (const path of OBSERVED_PATHS) {
    let expect = 0;
    for (const r of gen.seed) {
      if (pathKey(r.path) !== pathKey(path)) continue;
      expect = Math.max(
        expect,
        r.epoch ?? 0,
        ...r.siblings.map((s) => s.epoch),
      );
    }
    for (const k of relay.admission.admitted) {
      for (const op of w.envs.get(`${relay.instance}:${k}`)?.ops ?? [])
        if (pathKey(op.path) === pathKey(path))
          expect = Math.max(expect, op.epoch ?? 0);
    }
    const eu = relay.u.maxEpoch(path);
    if (eu !== relay.c.maxEpoch(path))
      fail(w, 'compaction', `relay maxEpoch(${path}) differs between twins`);
    if (eu !== expect)
      fail(
        w,
        'T2b',
        `${relay.instance}: maxEpoch(${path.join('.')}) ${eu}, retained + generation give ${expect}`,
      );
  }
  // admission answers are compared for dots the room HELD in this generation (seeded or admitted):
  // a refused dot can still carry a supersession mark injected by an unverified fresh write, and that
  // mark's collection changes `covers` (inside the declared fresh-write non-coverage)
  const heldNow = new Set(
    gen.seed.flatMap((r) =>
      r.siblings.map((s) => `${s.origin}@${s.hlc.p}.${s.hlc.l}`),
    ),
  );
  for (const k of relay.admission.admitted) {
    const e = w.envs.get(`${relay.instance}:${k}`);
    if (e) heldNow.add(`${e.origin}@${e.hlc.p}.${e.hlc.l}`);
  }
  const current = w.dots.filter(
    (d) =>
      d.instance === relay.instance &&
      heldNow.has(`${d.dot.origin}@${d.dot.hlc.p}.${d.dot.hlc.l}`),
  );
  for (const { path, dot } of current) {
    if (
      admits(relay.u, relayCtx(relay), path, dot) !==
      admits(relay.c, relayCtx(relay), path, dot)
    )
      fail(
        w,
        'compaction',
        `relay admission for ${dot.origin}@${dot.hlc.p} on ${path} depends on collection`,
      );
  }
  const ju = pcanon(materializeRegs(relay.u.checkpoint()));
  if (ju !== pcanon(materializeRegs(relay.c.checkpoint())))
    fail(w, 'compaction', `joiner from relay differs between twins`);
  ledgerCheck(w, relay.c, 'live relay');
  const rec = w.recovered;
  if (rec) {
    const store = rec.stores[0];
    if (rec.instance !== relay.instance)
      fail(
        w,
        'recovery',
        `recovered instance ${rec.instance} vs ${relay.instance}`,
      );
    if (pcanon(materializeRegs(store.checkpoint())) !== ju)
      fail(w, 'recovery', `joiner from recovered relay differs`);
    for (const path of OBSERVED_PATHS)
      if (store.maxEpoch(path) !== relay.u.maxEpoch(path))
        fail(w, 'recovery', `recovered maxEpoch(${path})`);
    for (const { path, dot } of current) {
      if (
        admits(relay.u, relayCtx(relay), path, dot) !==
        admits(store, relayCtx(rec), path, dot)
      )
        fail(
          w,
          'recovery',
          `recovered admission for ${dot.origin}@${dot.hlc.p} on ${path}`,
        );
    }
    if (extentCanon(rec.extent) !== extentCanon(relay.extent))
      fail(w, 'recovery', `recovered seed extent`);
    if (
      JSON.stringify(rec.admission.first) !==
      JSON.stringify(relay.admission.first)
    )
      fail(w, 'recovery', `recovered exemption floors`);
    if (
      JSON.stringify(rec.admission.settled) !==
      JSON.stringify(relay.admission.settled)
    )
      fail(w, 'recovery', `recovered settled vector`);
    if (
      [...rec.admission.admitted].sort().join() !==
      [...relay.admission.admitted].sort().join()
    )
      fail(w, 'recovery', `recovered ranges`);
    if (receiptsCanon(rec.receipts) !== receiptsCanon(relay.receipts))
      fail(w, 'recovery', `recovered receipts`);
    ledgerCheck(w, store, 'recovered relay');
  }
  for (const [id, o] of w.outcomes) {
    if (o.admitted + o.conflicts + o.discarded > 1 && o.admitted < 2)
      fail(w, 'T3', `intent ${id} classified twice ${JSON.stringify(o)}`);
  }
}

/** Liveness: every owed rehydration has completed (called after a drain under continuous traffic). */
export function owedCheck(w: World): void {
  for (const r of w.replicas.values())
    for (const [g, q] of w.gapLost.get(r.id) as Map<string, number>)
      if (
        g.startsWith(`${r.instance}:`) &&
        !r.admission.admitted.has(g.slice(r.instance.length + 1))
      )
        fail(
          w,
          'gap',
          `${r.id} never recovered relay delivery ${g} (seq ${q})`,
        );
  for (const [id, owed] of w.owedTruth)
    for (const [g, q] of owed)
      fail(
        w,
        'D6-live',
        `${id} still owes the rehydration of refused ${g} (seq ${q})`,
      );
}

/** T3 at the end of a run: every intent is admitted once, a conflict, discarded — or still pending. */
export function finalClassification(w: World): void {
  const pending = new Set<string>();
  for (const r of w.replicas.values())
    for (const t of [...r.tail, ...(r.rebase?.remaining ?? [])])
      pending.add(t.intent.id);
  for (const r of w.replicas.values()) {
    for (let i = 1; i <= r.intents; i++) {
      const id = `${r.id}:${i}`;
      const o = outcomeOf(w, id);
      const classes = o.admitted + o.conflicts + o.discarded;
      if (classes === 0 && !pending.has(id))
        fail(
          w,
          'T3',
          `intent ${id} vanished: never admitted, conflicted or discarded, and not pending`,
        );
      if (classes > 1 && o.admitted < 2)
        fail(w, 'T3', `intent ${id} ended in ${classes} classes`);
    }
  }
}

// ─── relay persistence: checkpoint, observer recovery, and AUTHORITATIVE crash recovery ─

export function relayCheckpoint(w: World): void {
  const admission = cloneAdmission(w.relay.admission);
  if (w.variant.checkpointNoFloors) admission.first = {};
  w.checkpoint = {
    at: w.journal.length,
    registers: w.relay.c.checkpoint(),
    admission,
    receipts: w.variant.checkpointNoReceipts
      ? new Map()
      : cloneReceipts(w.relay.receipts),
    instance: w.relay.instance,
    extent: w.variant.checkpointNoExtent ? new Map() : w.relay.extent,
    preCutMax: w.relay.preCutMax,
    everMax: { ...w.relay.everMax },
    refused: new Map(w.relay.refused),
  };
}
export function relayRecover(
  w: World,
  rnd: () => number,
): RelayCore | undefined {
  const cp = w.checkpoint;
  if (!cp) return undefined;
  const store = createRegisterStore();
  store.load(cp.registers);
  const core: RelayCore = {
    instance: cp.instance,
    stores: [store],
    admission: cloneAdmission(cp.admission),
    receipts: cloneReceipts(cp.receipts),
    extent: cp.extent,
    preCutMax: cp.preCutMax,
    everMax: { ...cp.everMax },
    refused: new Map(cp.refused),
    carryBaselines: w.variant.carryBaselines,
    bridgeHoles: w.variant.bridgeHoles,
    omitIngest: w.variant.omitIngest,
    corruptIngest: w.variant.corruptIngest,
    dropWater: w.variant.dropWater,
    excessWater: w.variant.excessWatermark,
  };
  const slice = w.journal.slice(cp.at);
  if (slice.some((e) => e.kind === 'cut')) count(w, 'recoverAcrossCut');
  for (const e of slice) {
    applyEntry(core, e);
    if (rnd() < 0.3) store.settle(core.admission.settled);
  }
  count(w, 'recoveries');
  ledgerCheck(w, store, 'after recovery');
  return core;
}
/** A relay CRASH: the recovered core becomes THE relay (its C store, admission, receipts, extent, floors). */
export function relayCrash(w: World, rnd: () => number): void {
  const core = relayRecover(w, rnd);
  if (!core) return;
  const r = w.relay;
  r.c = core.stores[0];
  r.stores = [r.u, r.c];
  r.admission = core.admission;
  r.receipts = core.receipts;
  r.extent = core.extent;
  r.preCutMax = core.preCutMax;
  r.everMax = core.everMax;
  r.refused = core.refused;
  w.recovered = undefined;
  count(w, 'relayCrashes');
  ledgerCheck(w, r.c, 'after relay crash');
}
export function reloadRelayStores(w: World): void {
  const fresh = (from: Store): Store => {
    const st = createRegisterStore();
    st.load(from.checkpoint());
    return st;
  };
  w.relay.u = fresh(w.relay.u);
  w.relay.c = fresh(w.relay.c);
  w.relay.stores = [w.relay.u, w.relay.c];
}

/** D11 hard budget, evaluated after every admitted commit and every step; never waits for quiescence. */
export function enforceBudget(w: World, budget: number): void {
  const counted = (): number => {
    if (w.variant.countAllLone) return loneTombstones(w.relay.c).length;
    const maintained = droppableTombstones(w.relay.c);
    const scan = droppableTombstonesScan(w.relay.c);
    if (maintained !== scan)
      fail(
        w,
        'count',
        `maintained droppable-tombstone count ${maintained} vs full scan ${scan}`,
      );
    return maintained;
  };
  if (!w.variant.noBudget && counted() > budget) {
    if ([...w.replicas.values()].some((x) => x.tail.length || x.rebase))
      count(w, 'budgetCutUnderLoad');
    if ([...w.replicas.values()].some((x) => x.pressed))
      count(w, 'budgetCutDuringCensus');
    cut(w, 'reaper', 'replay');
    count(w, 'budgetCuts');
  }
  if (counted() > budget)
    fail(
      w,
      'liveness',
      `counted tombstones ${counted()} > budget ${budget} after the cut`,
    );
}

// ─── the random driver ───────────────────────────────────────────────────────

export const CONTAINERS: readonly string[] = [
  pathKey(['b']),
  pathKey(['d']),
  pathKey(['d', 'e']),
];

/**
 * Classes that record an ACCEPTED residual — they never stop a run and are reported, not asserted:
 * `D6-residual` (the ghost route), `T1-residual` (T1 SCOPE: synthesizing folds) and
 * `T1-index` (r9: a positional-fold departure in a source holding INDEX-mode registers below an
 * array — outside the domain, where arrays are UNIT values; the contrast to `T1-positional`).
 */
export const FINDINGS = new Set(['D6-residual', 'T1-residual', 'T1-index']);
/**
 * Classes the ADVERSARIAL peer channel (n42) is expected to break: honest stamping holds them
 * at 0 in the base. `peerRefusedRetained` is a COUNTER, never a class: an OUT-OF-PRODUCTION
 * residual (no peer copies of document ops in relay rooms), reported in base and n42, never asserted.
 */
export const PEER_CHANNEL: readonly string[] = ['D6-fresh', 'stamp-discipline'];

export function run(
  seed: number,
  steps: number,
  variant: Variant = {},
  stopOn: (cls: string) => boolean = (c) => !FINDINGS.has(c),
): World {
  const rnd = mulberry32(seed);
  const ids = ['A', 'B', 'C'];
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)];
  // the base runs SELECTING folds only (the theorem's domain; the downstream application's rooms configure none); the
  // residual sweep runs synthesizing ones. Each replica picks its own configuration.
  const w = createWorld(ids, variant, (writer) => writer !== 'C'); // C never had bump authority
  for (const rep of w.replicas.values()) {
    rep.cfg =
      variant.cfg ?? pick(variant.residual ? RESIDUAL_CFGS : SELECTING_CFGS);
    rep.u = foldOf(rep.cfg, rep.id);
    rep.c = foldOf(rep.cfg, rep.id);
    rep.rk = foldOf(rep.cfg, rep.id);
    rep.u.load(w.gens[0].seed);
    rep.c.load(w.gens[0].seed);
    rep.rk.load(w.gens[0].seed);
    rep.cov = storeOf(w.gens[0].seed);
    rep.applied = new Map();
    persist(w, rep);
  }
  const GHOST = 'G';
  w.authored.set(GHOST, []);
  const ghostEntry = 5 + Math.floor(rnd() * 4);
  let ghostVersion = ghostEntry;
  let ghostStale = 0;
  const cursor = new Map<string, number>();
  const budget = rnd() < 0.8 ? Math.floor(rnd() * 2) : Infinity;
  w.budget = budget;
  const snapshots: RegisterCheckpoint[][] = [];
  const R0 = (id: string): Replica => w.replicas.get(id) as Replica;
  const reps = (): Replica[] => [...w.replicas.values()];
  const shuffled = <T>(xs: readonly T[]): T[] => {
    const out = [...xs];
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  };
  /** A connected replica catches up: current welcome, finished replay, outbox flushed in order. */
  const catchUp = (rep: Replica): boolean => {
    learn(w, rep);
    while (rep.rebase && rep.installed) replayStep(w, rep);
    for (const t of [...rep.tail]) toRelay(w, t.env);
    return rep.instance === w.relay.instance;
  };
  const commit = (
    rep: Replica,
    raw: StoreOp,
    opt: { bump?: boolean; lower?: (op: SyncOp) => SyncOp } = {},
  ): TailEntry | null => {
    if (!catchUp(rep)) return null;
    const t = author(w, rep.id, raw, opt);
    return t && toRelay(w, t.env) === 'admitted' ? t : null;
  };
  const valueFor = (path: readonly Key[]): unknown => {
    const n = Math.floor(rnd() * 5);
    const k = pathKey(path);
    if (!CONTAINERS.includes(k) || rnd() < 0.6) return n;
    if (k === pathKey(['b'])) return rnd() < 0.5 ? {} : { c: n };
    if (k === pathKey(['d']))
      return rnd() < 0.4 ? {} : { e: rnd() < 0.5 ? {} : { f: n } };
    return rnd() < 0.5 ? {} : { f: n };
  };
  const rawOp = (path: readonly Key[]): StoreOp => {
    const k = rnd();
    return k < 0.55
      ? { kind: 'set', path, next: valueFor(path) }
      : k < 0.85
        ? { kind: 'delete', path, prev: undefined }
        : { kind: 'clear', path };
  };

  // ─── r9: array-valued writes and the N8 container step, on a SECOND rng stream ───
  // The main stream draws exactly as before; `ra` decides only the r9 steps. INDEX-mode runs (30%)
  // also emit per-slot ops below the array paths (`diffOps` with `arrays: 'index'`: same length ⇒
  // per-index descent) — the out-of-domain contrast; every other run is UNIT mode (the downstream application's default).
  const ra = mulberry32(seed + 0x51ed27);
  const pickA = <T>(xs: readonly T[]): T => xs[Math.floor(ra() * xs.length)];
  const indexRun = ra() < 0.3;
  const elemFor = (path: readonly Key[]): unknown => {
    const n = Math.floor(ra() * 100);
    if (path[0] === 'l') return n;
    if (path[0] === 'm')
      return ra() < 0.5 ? { x: n } : { x: n, y: Math.floor(ra() * 100) };
    return [n, Math.floor(ra() * 100)];
  };
  /** A slot edited in place: a scalar, a record key set/added/removed, an inner array slot. */
  const editSlot = (path: readonly Key[], slot: unknown): unknown => {
    if (path[0] === 'm' && isObj(slot)) {
      const k = ra();
      const copy = { ...slot };
      if (k < 0.3 && Object.keys(copy).length > 1)
        delete copy[pickA(Object.keys(copy))];
      else copy[k < 0.65 ? 'x' : 'y'] = Math.floor(ra() * 100);
      return copy;
    }
    if (path[0] === 'n' && Array.isArray(slot) && slot.length) {
      const copy = slot.slice();
      copy[Math.floor(ra() * copy.length)] = Math.floor(ra() * 100);
      return copy;
    }
    return elemFor(path);
  };
  /** JSON values only (the PATH/VALUE precondition): a materialized hole or undefined is not carried. */
  const wireable = (v: unknown): boolean =>
    v === undefined || pcanon(v) === pcanon(JSON.parse(JSON.stringify(v)));
  const arrayStep = (): void => {
    const id = pickA(ids);
    const rep = R0(id);
    const path = pickA(ARRAY_PATHS) as Key[];
    const shown = lookup(rep.u.materialize(), path);
    const cur = shown.value;
    if (shown.found && !wireable(cur)) {
      count(w, 'arraySkippedUnwireable');
      return;
    }
    // `prev` as op-sync's diff carries it: the replica's current value at the path, absent ⇒ none
    const prev = shown.found ? { prev: cur } : {};
    const k = ra();
    let raw: StoreOp;
    if (indexRun && Array.isArray(cur) && cur.length && k < 0.4) {
      const i = Math.floor(ra() * cur.length);
      const slot = cur[i];
      if (path[0] === 'm' && isObj(slot) && ra() < 0.6) {
        const key = ra() < 0.6 ? 'x' : 'y';
        raw =
          Object.hasOwn(slot, key) && ra() < 0.45
            ? { kind: 'delete', path: [...path, i, key], prev: undefined }
            : {
                kind: 'set',
                path: [...path, i, key],
                next: Math.floor(ra() * 100),
                ...(Object.hasOwn(slot, key) ? { prev: slot[key] } : {}),
              };
      } else if (path[0] === 'n' && Array.isArray(slot) && slot.length) {
        const j = Math.floor(ra() * slot.length);
        raw = {
          kind: 'set',
          path: [...path, i, j],
          next: Math.floor(ra() * 100),
          prev: slot[j],
        };
      } else
        raw = {
          kind: 'set',
          path: [...path, i],
          next: editSlot(path, slot),
          prev: slot,
        };
      count(w, 'arrayIndexOps');
    } else if (Array.isArray(cur) && k < 0.88) {
      const next = cur.slice();
      const kk = ra();
      if (kk < 0.75 && next.length) {
        // same length: one or two slots edited (concurrent writers hit different or the same slots)
        for (let e = ra() < 0.4 ? 2 : 1; e > 0; e--) {
          const i = Math.floor(ra() * next.length);
          next[i] = editSlot(path, next[i]);
        }
        count(w, 'arraySlotEdits');
      } else if (kk < 0.9 || next.length < 2) {
        if (ra() < 0.5 || !next.length) next.push(elemFor(path));
        else next.pop();
        count(w, 'arrayResizes');
      } else {
        const i = Math.floor(ra() * next.length);
        const j = (i + 1 + Math.floor(ra() * (next.length - 1))) % next.length;
        [next[i], next[j]] = [next[j], next[i]];
        count(w, 'arrayMoves');
      }
      raw = { kind: 'set', path, next, prev: cur };
    } else if (!Array.isArray(cur) && k < 0.88) {
      const len = 2 + Math.floor(ra() * 2);
      raw = {
        kind: 'set',
        path,
        next: Array.from({ length: len }, () => elemFor(path)),
        ...prev,
      };
    } else if (k < 0.96) raw = { kind: 'delete', path, prev: undefined };
    else raw = { kind: 'clear', path };
    if (author(w, id, raw)) count(w, 'arrayWrites');
  };
  /**
   * The positional shape on purpose (most random concurrency is two CREATIONS, which carry no `prev`
   * and keep the winner whole): x writes a base array, y and z receive it from the relay and edit a
   * slot each from that same base without seeing each other — a slot merge the fold must synthesize.
   */
  const positionalStep = (): void => {
    const x = pickA(ids);
    const y = pickA(ids.filter((i) => i !== x));
    const z = ids.find((i) => i !== x && i !== y) as string;
    const path = pickA(ARRAY_PATHS) as Key[];
    const at = (id: string) => lookup(R0(id).u.materialize(), path);
    if (!catchUp(R0(x))) return;
    const was = at(x);
    if (was.found && !wireable(was.value)) return;
    const base = Array.from({ length: 2 + Math.floor(ra() * 3) }, () =>
      elemFor(path),
    );
    const b = commit(R0(x), {
      kind: 'set',
      path,
      next: base,
      ...(was.found ? { prev: was.value } : {}),
    });
    if (!b) return;
    for (const id of [y, z])
      if (!catchUp(R0(id)) || toReplica(w, b.env, R0(id)) !== 'ok') return;
    for (const id of [y, z]) {
      const cur = at(id).value;
      if (!Array.isArray(cur) || !wireable(cur)) return;
      const next = cur.slice();
      const i = Math.floor(ra() * next.length);
      next[i] = editSlot(path, next[i]);
      const t = author(w, id, { kind: 'set', path, next, prev: cur });
      if (!t || toRelay(w, t.env) !== 'admitted') return;
    }
    count(w, 'scenarioPositional');
  };
  /**
   * N8: a container `set` over a path that holds a lone descendant tombstone. The
   * schedule: root `{d:{}}` (a migration mints it from `d = {}`), `delete d.e`
   * (droppable: nothing contains it), then a writer that never saw the delete sets `d = {e:1}` — no
   * expansion clear reaches d.e, its delete stays live and is now contained: the counter must
   * reclassify a DESCENDANT of the written path (class `count` compares it with the full scan).
   */
  const n8Step = (): void => {
    const x = pickA(ids);
    const y = pickA(ids.filter((i) => i !== x));
    if (!commit(R0(x), { kind: 'set', path: ['d'], next: {} })) return;
    cut(w, 'migration', 'discard');
    const Y = R0(y);
    while (Y.inbox.length) deliverWelcome(w, Y, 0); // y installs the minted root BEFORE the delete
    if (Y.instance !== w.relay.instance) return;
    if (!commit(R0(x), { kind: 'delete', path: ['d', 'e'], prev: undefined }))
      return;
    const before = droppableTombstonesScan(w.relay.c);
    const t = author(w, y, { kind: 'set', path: ['d'], next: { e: 1 } }); // y never saw the delete
    if (!t || toRelay(w, t.env) !== 'admitted') return;
    const stillLive = w.relay.c
      .siblings(['d', 'e'])
      .some((s) => s.kind === 'delete');
    if (stillLive && droppableTombstonesScan(w.relay.c) < before)
      count(w, 'reachN8');
    count(w, 'scenarioN8');
  };

  // below-max delivery: a transport that swaps two consecutive relay-sequenced envelopes of one origin for one
  // replica, on a THIRD rng stream (the main and r9 streams draw exactly as before)
  const ro = mulberry32(seed + 0x0e4de2);
  const reorderStep = (): void => {
    const rep = reps()[Math.floor(ro() * 3)];
    const froms = [...w.authored.keys()].filter(
      (o) => w.owner.get(o) !== rep.id,
    );
    if (!froms.length) return;
    const from = froms[Math.floor(ro() * froms.length)];
    const key = `${from}>${rep.id}`;
    const i = cursor.get(key) ?? 0;
    const queue = w.authored.get(from) as OpEnvelope[];
    const [a, b] = [queue[i], queue[i + 1]];
    const sequenced = (e?: OpEnvelope): boolean =>
      !!e && e.instance === rep.instance && w.seqOf.has(gkey(e));
    if (!sequenced(a) || !sequenced(b)) return;
    toReplica(w, b, rep);
    toReplica(w, a, rep);
    cursor.set(key, i + 2);
    count(w, 'reorders');
  };
  for (let step = 0; step < steps; step++) {
    if (variant.reorder && ro() < 0.15) reorderStep();
    if (!variant.noArrays) {
      const arrays = ra() < 0.15;
      if (arrays) arrayStep();
      const shaped = ra() < 0.03;
      if (shaped) positionalStep();
      const n8 = ra() < 0.005 && !variant.noN8Step;
      if (n8) n8Step();
      // an r9 step is a driver step of its own: the client record persists at its boundary (an
      // authored envelope is on the wire only with its outbox entry durable — without this, a crash
      // in the same driver step re-used the lost envelope's version: a harness artifact, root-caused)
      if (arrays || shaped || n8) for (const rep of reps()) persist(w, rep);
    }
    const r = rnd();
    if (r < 0.2) {
      const id = pick(ids);
      const p1 = pick(PATHS);
      const raws: StoreOp[] = [rawOp(p1)];
      if (rnd() < 0.25) {
        // D-e: a multi-op envelope (unrelated paths: a nested pair would stamp a duplicate path,
        // which the wire rejects as `dup-path` — a real diff never emits both) under ONE bump flag
        const p2 = pick(
          PATHS.filter(
            (p) =>
              pathKey(p) !== pathKey(p1) &&
              !isPrefix(p, p1) &&
              !isPrefix(p1, p),
          ),
        );
        raws.push(rawOp(p2));
      }
      const lower =
        rnd() < 0.25
          ? (op: SyncOp): SyncOp => ({
              ...op,
              epoch: Math.floor(rnd() * ((op.epoch ?? 0) + 1)),
            })
          : undefined;
      author(w, id, raws, { bump: id !== 'C' && rnd() < 0.15, lower });
    } else if (r < 0.22) {
      const path = pick(PATHS);
      const stale =
        ghostVersion > ghostEntry && ghostStale < ghostEntry - 1 && rnd() < 0.3;
      w.clock += 1;
      const v = stale ? ++ghostStale : ++ghostVersion;
      const hlc = stale ? { p: 1 + ghostStale, l: 0 } : stampAt(w.clock);
      const env: OpEnvelope = {
        proto: MESH_PROTO_VERSION,
        instance: w.relay.instance,
        policyVersion: 0,
        origin: GHOST,
        writer: GHOST,
        version: v,
        hlc,
        ops: [{ kind: 'set', path, next: `ghost-${v}`, cites: [], epoch: 0 }],
      };
      w.envs.set(gkey(env), env);
      (w.authored.get(GHOST) as OpEnvelope[]).push(env);
      w.dots.push({
        instance: env.instance,
        path,
        dot: { origin: GHOST, hlc },
      });
    } else if (r < 0.44) {
      const from = pick([...w.authored.keys()]);
      const owner = w.owner.get(from);
      const targets: (Replica | 'relay')[] = reps().filter(
        (x) => x.id !== owner,
      );
      targets.push('relay');
      const to = pick(targets);
      const key = `${from}>${to === 'relay' ? 'relay' : to.id}`;
      const i = cursor.get(key) ?? 0;
      const queue = w.authored.get(from) as OpEnvelope[];
      if (i < queue.length) {
        const res =
          to === 'relay' ? toRelay(w, queue[i]) : toReplica(w, queue[i], to);
        if (res !== 'future') cursor.set(key, i + 1);
      }
      if (rnd() < 0.2 && i > 0) {
        const dup = queue[Math.floor(rnd() * i)];
        if (to === 'relay') toRelay(w, dup, false);
        else toReplica(w, dup, to);
      }
    } else if (r < 0.47) {
      // a reconnect: one replica resends its whole outbox to the relay, in order; after a restart
      // only once its welcome installed
      const rep = pick(reps());
      if (rep.installed) for (const t of [...rep.tail]) toRelay(w, t.env);
    } else if (r < 0.57) {
      const busy = reps().filter((x) => x.rebase);
      if (busy.length) replayStep(w, pick(busy));
    } else if (r < 0.65) {
      // D-d: deliver one queued welcome, in ANY order, sometimes duplicated
      const waiting = reps().filter((x) => x.inbox.length);
      if (waiting.length) {
        const rep = pick(waiting);
        const i = Math.floor(rnd() * rep.inbox.length);
        if (rnd() < 0.2) rep.inbox.push(rep.inbox[i]);
        deliverWelcome(w, rep, i);
      }
    } else if (r < 0.67) {
      postWelcome(w, pick(reps())); // a rejoin request
    } else if (r < 0.71) {
      const waiting = reps().filter((x) => x.unresolved.length);
      if (waiting.length) resolve(w, pick(waiting), rnd() < 0.7);
    } else if (r < 0.76) {
      const to = pick<Replica | 'relay'>([...reps(), 'relay']);
      if (to === 'relay') {
        const eager: Record<string, Hlc> = {};
        for (const o of [
          ...w.authored.keys(),
          ...w.gens.map((g) => g.instance),
        ])
          eager[o] = w.maxHlc;
        w.relay.c.settle(
          variant.eagerSettle ? eager : w.relay.admission.settled,
        );
        if (variant.eagerSettle)
          for (const x of reps()) {
            x.c.settle(eager); // eager on every C twin
            x.cov.settle(eager);
          }
        if (w.recovered && rnd() < 0.5)
          w.recovered.stores[0].settle(w.recovered.admission.settled);
      } else {
        to.c.settle(to.admission.settled);
        to.cov.settle(to.admission.settled);
      }
    } else if (r < 0.79) {
      if (!w.checkpoint || rnd() < 0.5) relayCheckpoint(w);
      else w.recovered = relayRecover(w, rnd);
    } else if (r < 0.8) {
      relayCrash(w, rnd);
    } else if (r < 0.84) {
      // a replica crash, at a crash point of a replay or a welcome installation, between a relay
      // refusal and the persisted Conflict (D-b″), or between steps
      const rep = pick(reps());
      const k = rnd();
      const open = rep.tail.filter(
        (t) =>
          t.instance === w.relay.instance &&
          !w.relay.admission.admitted.has(keyOfEnv(t.env)),
      );
      if (open.length && k < 0.25 && rep.installed) {
        const ans = toRelay(w, open[0].env);
        if (ans === 'unknown-citation' || ans === 'epoch-bump') {
          count(w, 'crashAfterRefusal');
          reload(w, rep);
        }
      } else if (rep.rebase && k < 0.4)
        replayStep(w, rep, 1 + Math.floor(rnd() * 4));
      else if (rep.inbox.length && k < 0.7)
        deliverWelcome(
          w,
          rep,
          Math.floor(rnd() * rep.inbox.length),
          1 + Math.floor(rnd() * 3),
        );
      else reload(w, rep);
      if (rnd() < 0.3) reloadRelayStores(w);
    } else if (r < 0.85) {
      reload(w, pick(reps()), true); // a reboot: the same origin, nothing sent before its welcome
    } else if (r < 0.875) {
      const rep = pick(reps());
      rep.connected = !rep.connected; // a member leaves or (re)joins, not ready (P-5)
      rep.pressed = false;
      declare(w, rep);
      count(w, rep.connected ? 'joins' : 'leaves');
    } else if (r < 0.9) {
      // a connected member presses Compact: flush, then pressed (a later write un-readies it)
      const rep = pick(
        reps()
          .filter((x) => x.connected)
          .concat(reps().slice(0, 0)),
      );
      if (rep?.connected) {
        if (rep.installed) for (const t of [...rep.tail]) toRelay(w, t.env); // C7

        rep.pressed = true;
        declare(w, rep);
        count(w, 'presses');
      }
    } else if (r < 0.925) {
      const k = rnd();
      if (k < 0.5) cut(w, 'reaper', 'replay');
      else if (k < 0.75 || !snapshots.length) cut(w, 'migration', 'discard');
      else cut(w, 'rollback', 'discard', pick(snapshots));
    } else if (r < 0.935 || variant.noScenarios) {
      snapshots.push(w.relay.c.checkpoint());
    } else if (r < 0.95) {
      // Shape: O writes p, X sees it and holds a write citing it; a cut seeds p with O's dot;
      // Y supersedes it, O settles past it, the relay collects; X learns later
      const [o, x, y] = shuffled(ids);
      const p = pick(PATHS) as Key[];
      const a = commit(R0(o), { kind: 'set', path: p, next: 'o' });
      if (
        a &&
        catchUp(R0(x)) &&
        toReplica(w, a.env, R0(x)) === 'ok' &&
        author(w, x, { kind: 'set', path: p, next: 'x' })
      ) {
        cut(w, 'reaper', 'replay');
        commit(R0(y), { kind: 'set', path: p, next: 'y' });
        commit(R0(o), { kind: 'set', path: pick(PATHS) as Key[], next: 'q' });
        w.relay.c.settle(w.relay.admission.settled);
        count(w, 'scenarioF2a');
      }
    } else if (r < 0.962) {
      // Carry shape: an owner bumps p, C (no authority) sees it and holds a carry; the owner rewrites p
      // at a non-carrying epoch 0; a cut keeps only the newer sibling and the baseline
      const o = pick(['A', 'B']);
      const p = pick(PATHS) as Key[];
      const a = commit(
        R0(o),
        { kind: 'set', path: p, next: 'bump' },
        { bump: true },
      );
      if (
        a &&
        catchUp(R0('C')) &&
        toReplica(w, a.env, R0('C')) === 'ok' &&
        author(w, 'C', { kind: 'set', path: p, next: 'carry' })
      ) {
        commit(
          R0(o),
          { kind: 'set', path: p, next: 'rewrite' },
          { lower: (op) => ({ ...op, epoch: 0 }) },
        );
        cut(w, 'reaper', 'replay');
        count(w, 'scenarioF4');
      }
    } else if (r < 0.975) {
      // Shape: O1 seen by X; Y supersedes it before the cut; X holds a write citing O1; after the
      // cut O writes p again and Y supersedes that; X learns later
      const [o, x, y] = shuffled(ids);
      const p = pick(PATHS) as Key[];
      const a = commit(R0(o), { kind: 'set', path: p, next: 'o1' });
      if (
        a &&
        catchUp(R0(x)) &&
        toReplica(w, a.env, R0(x)) === 'ok' &&
        catchUp(R0(y)) &&
        toReplica(w, a.env, R0(y)) !== 'future'
      ) {
        commit(R0(y), { kind: 'set', path: p, next: 'y1' });
        if (author(w, x, { kind: 'set', path: p, next: 'x' })) {
          cut(w, 'reaper', 'replay');
          commit(R0(o), { kind: 'set', path: p, next: 'o2' });
          commit(R0(y), { kind: 'set', path: p, next: 'y2' });
          if (rnd() < 0.5) w.relay.c.settle(w.relay.admission.settled);
          count(w, 'scenarioF7');
        }
      }
    } else if (r < 0.99) {
      // D-b shape: Y and X hold pending writes (X's cites Y's); a cut; Y replays and X receives that
      // replay by PEER COPY before the relay does; X's replay is covered locally — and refused
      const [y, x] = shuffled(ids);
      const p = pick(PATHS) as Key[];
      if (catchUp(R0(y)) && catchUp(R0(x))) {
        const ty = author(w, y, { kind: 'set', path: p, next: 'y' });
        if (
          ty &&
          toReplica(w, ty.env, R0(x)) === 'ok' &&
          author(w, x, { kind: 'set', path: p, next: 'x' })
        ) {
          cut(w, 'reaper', 'replay');
          learn(w, R0(y));
          learn(w, R0(x));
          while (R0(y).rebase) replayStep(w, R0(y));
          const yr = R0(y).tail.find((t) => t.intent.id === ty.intent.id);
          if (yr && toReplica(w, yr.env, R0(x)) === 'ok') {
            while (R0(x).rebase) replayStep(w, R0(x));
            for (const t of [...R0(x).tail]) toRelay(w, t.env);
            count(w, 'scenarioDb');
          }
        }
      }
    } else {
      // D-b″ shape: an owner bumps p (not yet at the relay), C sees it by peer copy and writes p with
      // the carried epoch; C's record persists; the relay refuses (epoch-bump) and C crashes before
      // its Conflict persists — it must re-learn the refusal on its next same-generation resend
      const o = pick(['A', 'B']);
      const p = pick(PATHS) as Key[];
      if (catchUp(R0(o)) && catchUp(R0('C'))) {
        const a = author(
          w,
          o,
          { kind: 'set', path: p, next: 'bump' },
          { bump: true },
        );
        const c =
          a &&
          toReplica(w, a.env, R0('C')) === 'ok' &&
          author(w, 'C', { kind: 'set', path: p, next: 'carry' });
        if (c) {
          persist(w, R0('C'));
          if (toRelay(w, c.env) === 'epoch-bump') {
            count(w, 'crashAfterRefusal');
            reload(w, R0('C'));
          }
          count(w, 'scenarioDb2');
        }
      }
    }
    for (const rep of reps()) persist(w, rep); // the client record: atomic at the step boundary
    enforceBudget(w, budget);
    consensusCheck(w);
    observe(w);
    if ([...w.violations.keys()].some(stopOn)) {
      for (const [cls, msg] of w.violations)
        w.violations.set(cls, `seed ${seed} step ${step}: ${msg}`);
      return w;
    }
  }
  // Liveness DRAIN under continuous traffic: each round a fresh write by a replica that owes
  // nothing reaches everyone; in round 0 it OVERTAKES the queued welcomes (the overtaking race: a rehydrate
  // older than traffic is rejected), afterwards one relay socket orders them (FIFO: queued welcomes first)
  const traffic = (): void => {
    const free = reps().filter(
      (x) => !(w.owedTruth.get(x.id) as Map<string, number>).size,
    );
    const t = free.length
      ? commit(pick(free), { kind: 'set', path: pick(PATHS), next: 'drain' })
      : null;
    if (t)
      for (const rep of reps())
        if (w.owner.get(t.env.origin) !== rep.id) toReplica(w, t.env, rep);
  };
  for (let round = 0; round < 4; round++) {
    if (round === 0) traffic();
    for (const rep of reps())
      while (rep.inbox.length) deliverWelcome(w, rep, 0);
    if (round > 0) traffic();
    for (const rep of reps()) persist(w, rep);
    observe(w);
  }
  for (const rep of reps()) while (rep.inbox.length) deliverWelcome(w, rep, 0);
  owedCheck(w);
  finalClassification(w);
  for (const [cls, msg] of w.violations)
    w.violations.set(cls, `seed ${seed} end: ${msg}`);
  return w;
}

export type Sweep = {
  first: Map<string, string>;
  failing: Map<string, number>;
  n: Record<string, number>;
  ms: number;
};
export const sweeps = new Map<string, Sweep>();
export const REACH = [
  'freshRefusedResidual',
  'reachF2a',
  'reachF4',
  'reachF7',
  'refusalConflicts',
  'budgetCutDuringCensus',
  'reboots',
  'welcomeStale',
  'cut:consensus',
  'keptMultiLive',
  'droppedClearMasked',
  'crashAfterRefusal',
  'refusalRelearned',
];
export function sweep(
  name: string,
  variant: Variant,
  seeds: number,
  steps: number,
  stopOn?: (cls: string) => boolean,
): Sweep {
  const hit = sweeps.get(name);
  if (hit) return hit;
  const t0 = Date.now();
  const s: Sweep = { first: new Map(), failing: new Map(), n: {}, ms: 0 };
  for (let seed = 0; seed < seeds; seed++) {
    const w = run(seed, steps, variant, stopOn);
    for (const [cls, msg] of w.violations) {
      if (!s.first.has(cls)) s.first.set(cls, msg);
      s.failing.set(cls, (s.failing.get(cls) ?? 0) + 1);
    }
    for (const [k, v] of Object.entries(w.n)) s.n[k] = (s.n[k] ?? 0) + v;
    for (const k of REACH)
      if (w.n[k]) s.n[`seeds:${k}`] = (s.n[`seeds:${k}`] ?? 0) + 1;
  }
  s.ms = Date.now() - t0;
  sweeps.set(name, s);
  return s;
}

export const SEEDS = 600;
export const STEPS = 100;

export const clean = (s: Sweep, ...classes: string[]): void => {
  for (const c of classes)
    expect(s.first.get(c), `${c} violated`).toBeUndefined();
};
/** A neuter must be OBSERVABLE: the named property fails on at least one seed. */
export const observed = (s: Sweep, cls: string): string => {
  expect(
    s.failing.get(cls) ?? 0,
    `${cls} never failed under the neuter`,
  ).toBeGreaterThan(0);
  return s.first.get(cls) as string;
};
export const neuterLog: Record<string, string> = {};
export const N = (s: Sweep, k: string): number => s.n[k] ?? 0;
export const ALL = [
  'T1',
  'T1-diff',
  'T1-preserve',
  'T1-positional',
  'positional-closure',
  'T2a',
  'T2a-gc',
  'T2b',
  'T2c',
  'converge',
  'precut',
  'D6-engine',
  'D6-refusal',
  'D6-drop',
  'D6-visible',
  'D6-live',
  'D6-fresh',
  'stamp-discipline',
  'tripwire',
  'T3',
  'T3-double',
  'T3-order',
  'T3-apply',
  'ledger',
  'ledger-discharge',
  'T3-resurrect',
  'T3-recrash',
  'crash',
  'recovery',
  'liveness',
  'consensus',
  'census-flag',
  'compaction',
  'welcome',
  'welcome-order',
  'peer-retain',
  'wire',
  'count',
  'admitLocal',
  'gap',
  'replay-order',
];

// ─── pinned schedules (never retired; every r1–r3 pin kept, re-expressed where the premise changed) ─

export const W = (
  variant: Variant = {},
  canBump?: (writer: string) => boolean,
  rootless = false,
): World => createWorld(['A', 'B', 'C'], variant, canBump, rootless);
export const setOp = (path: Key[], next: unknown): StoreOp => ({
  kind: 'set',
  path,
  next,
});
export const delOp = (path: Key[]): StoreOp => ({
  kind: 'delete',
  path,
  prev: undefined,
});
export const clearOp = (path: Key[]): StoreOp => ({ kind: 'clear', path });
export const R = (w: World, id: string): Replica =>
  w.replicas.get(id) as Replica;
export const sync = (w: World): void => {
  for (const r of w.replicas.values()) persist(w, r);
};
export const replayAll = (w: World, id: string): void => {
  while (R(w, id).rebase && R(w, id).installed) replayStep(w, R(w, id));
};
export const lastTail = (w: World, id: string): TailEntry =>
  R(w, id).tail[R(w, id).tail.length - 1];
export const relayValue = (
  w: World,
  path: Key[],
  cfg: FoldCfg = 'default',
): unknown => lookup(materializeRegs(w.relay.c.checkpoint(), cfg), path).value;
export const okWorld = (w: World): void => {
  sync(w);
  observe(w);
  expect(Object.fromEntries(w.violations)).toEqual({});
};
export const committed = (
  w: World,
  id: string,
  raw: StoreOp | StoreOp[],
  opt: { bump?: boolean; lower?: (op: SyncOp) => SyncOp } = {},
): TailEntry => {
  const t = author(w, id, raw, opt) as TailEntry;
  expect(toRelay(w, t.env)).toBe('admitted');
  return t;
};
export const copyTo = (w: World, t: TailEntry, ...to: string[]): void => {
  for (const id of to) expect(toReplica(w, t.env, R(w, id))).toBe('ok');
};
export const flush = (w: World, id: string): RelayAnswer[] =>
  [...R(w, id).tail].map((t) => toRelay(w, t.env));
export const owner = (writer: string): boolean => writer === 'A';
export const atEpoch =
  (e: number) =>
  (op: SyncOp): SyncOp => ({ ...op, epoch: e });
/** A member presses Compact (its client re-sends the ready flag); a (dis)connect is a declaration change too. */
export const press = (w: World, id: string): void => {
  R(w, id).pressed = true;
  declare(w, R(w, id));
};
export const setConnected = (
  w: World,
  id: string,
  connected: boolean,
): void => {
  R(w, id).connected = connected;
  R(w, id).pressed = false;
  declare(w, R(w, id));
};
/** r7: violations other than the classes the adversarial peer channel (n42) is EXPECTED to break. */
export const beyondPeer = (w: World): Record<string, string> => {
  const v = Object.fromEntries(w.violations);
  for (const c of PEER_CHANNEL) delete v[c];
  return v;
};
export const outcome = (w: World, id: string): Outcome => {
  sync(w);
  return outcomeOf(w, id);
};
