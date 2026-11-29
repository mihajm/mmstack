import {
  runCached,
  testIds,
  why as modelWhy,
  type Decision as ModelDecision,
  type SpecRecord as ModelRecord,
  type Store,
} from './model/cache';
import { unparsable, type FnExpr, type Item, type Program } from './model/lang';
import {
  runSpec,
  type Collected,
  type FileReport,
  type Probe,
  type Result as ModelResult,
} from './model/truth';
import { RULES, Tree as ModelTree, testName, type Rules } from './model/units';
import { guard, rerun, type Tripped } from './decide';
import {
  confirmation,
  record as realRecord,
  toConfirm,
  why as realWhy,
  SUITES_CHANGED,
  type Confirm,
  type Decision,
  type FileReason,
  type Result,
  type Settle,
  type SpecRecord as RealRecord,
} from './record';
import type { Recording, TestRecording } from './recording';
import { tree as realTree, type Tree as RealTree } from './tree';
import { packageKey, print } from './tree.parity.print';

/** One call of the model's runner, as the model's cache made it. */
export type Call = {
  spec: string;
  probe: Probe;
  selected: boolean;
  out: FileReport;
  time: number;
  /** What the runner collected, for a call whose probe is not a recorder. */
  collected?: Collected[];
};

type Access = { exposed: boolean; wrote: boolean };
type Window = {
  fns: Set<string>;
  expands: Set<string>;
  fs: Set<string>;
  access: Map<string, Access>;
  reflects: boolean;
};

/** What the model's recorder holds after a run: its public fields. */
export type Seen = {
  file: Window;
  tests: Map<string, Window>;
  hooks: Map<string, Map<string, Access>>;
  dynRoots: Set<string>;
  anchors: Map<string, string[]>;
  timedOut: Set<string>;
  overlaps: string[][];
  stray: boolean;
  opaque: boolean;
  bare: number;
  shared: boolean;
  info: Map<string, Collected>;
  ids: Map<number, string>;
  order: string[];
  batches(): string[][];
  loose(): boolean;
};

const isRecorder = (p: Probe): p is Probe & Seen =>
  'anchors' in p && 'timedOut' in p && 'info' in p;

const unmissing = (id: string) =>
  id.replace(/^missing:/, '').replace(/([#:])missing:/, '$1');

/**
 * The real tree's ids read as the model's and back: a registration's header
 * is a writing of real syntax, so the ids that embed one are paired by the
 * order of registrations and suites.
 */
export class Pairing {
  readonly exact = new Map<string, string>();
  readonly back = new Map<string, string>();
  private prefixes: [string, string][] = [];
  private backPrefixes: [string, string][] = [];
  readonly problems: string[] = [];

  static of(m: ModelTree, r: RealTree, specs: string[]): Pairing {
    const out = new Pairing();
    for (const spec of specs) {
      const tm = m.registered(spec);
      const tr = r.registered(spec);
      if (tm.length !== tr.length) {
        out.problems.push(
          `${spec}: ${tm.length} registered tests in the model, ${tr.length} in the real tree`,
        );
        continue;
      }
      tm.forEach((x, n) => {
        out.pair(tr[n]!, x);
        out.prefixes.push([`${tr[n]!}/`, `${x}/`]);
      });
      const sm = m.suitesOf(spec);
      const sr = r.suitesOf(spec);
      const kinds = (xs: string[]) =>
        xs.map((x) => (x.startsWith('d:') ? 'd' : x)).join('');
      if (kinds(sm) !== kinds(sr)) {
        out.problems.push(`${spec}: the suites differ in shape`);
        continue;
      }
      const stackM: string[] = [];
      const stackR: string[] = [];
      sm.forEach((x, n) => {
        const y = sr[n]!;
        if (x === ')') {
          stackM.pop();
          stackR.pop();
          return;
        }
        if (!x.startsWith('d:')) return;
        out.pair(y, x);
        stackM.push(x.slice(2));
        stackR.push(y.slice(2));
        const pm = stackM.join(' > ');
        const pr = stackR.join(' > ');
        out.prefixes.push([`fn:${spec}#${pr}$`, `fn:${spec}#${pm}$`]);
        out.prefixes.push([`suite:${spec}#${pr}#`, `suite:${spec}#${pm}#`]);
      });
    }
    out.prefixes.sort((a, b) => b[0].length - a[0].length);
    out.backPrefixes = out.prefixes
      .map(([a, b]): [string, string] => [b, a])
      .sort((a, b) => b[0].length - a[0].length);
    return out;
  }

  private pair(own: string, model: string) {
    const was = this.exact.get(own);
    if (was !== undefined && was !== model)
      this.problems.push(`the real ${own} stands for two of the model's`);
    this.exact.set(own, model);
    const back = this.back.get(model);
    if (back !== undefined && back !== own)
      this.problems.push(`the model's ${model} stands for two real ones`);
    this.back.set(model, own);
  }

  private static through(
    id: string,
    exact: Map<string, string>,
    prefixes: [string, string][],
  ): string {
    const hit = exact.get(id);
    if (hit !== undefined) return hit;
    for (const [from, to] of prefixes)
      if (id.startsWith(from)) return to + id.slice(from.length);
    return id;
  }

  toModel = (id: string) =>
    unmissing(Pairing.through(id, this.exact, this.prefixes));
  toOwn = (id: string) => Pairing.through(id, this.back, this.backPrefixes);
}

/** The model's program and the real tree printed from it, with the pairing of their ids. */
export type Sides = {
  p: Program;
  m: ModelTree;
  r: RealTree;
  pairing: Pairing;
};

export function sides(p: Program, rules: Rules): Sides {
  const m = new ModelTree(p, rules);
  const r = realTree({
    ...print(p, p.platform ?? 'vitest').project,
    env: m.envKey(),
  });
  return { p, m, r, pairing: Pairing.of(m, r, p.specs) };
}

const FS_WORDS: Record<string, string> = {
  file: 'content',
  dir: 'listing',
  exists: 'presence',
};

/** A read key of the model's recorder in the real recorder's words: `file:` is `content:`, `dir:` is `listing:`, `exists:` is `presence:`. */
export function realFsKey(key: string): string {
  const at = key.indexOf(':');
  const kind = FS_WORDS[key.slice(0, at)];
  if (kind === undefined)
    throw new Error(`a model read key of no known kind: ${key}`);
  return `${kind}:${key.slice(at + 1)}`;
}

/** The disk of a program as the wiring hands it to the record and the decision: a real read key to the model's fact of it now. */
export function fsOf(m: ModelTree): (key: string) => string {
  const back = new Map(Object.entries(FS_WORDS).map(([a, b]) => [b, a]));
  return (key) => {
    const at = key.indexOf(':');
    const kind = back.get(key.slice(0, at)) as
      | 'file'
      | 'dir'
      | 'exists'
      | undefined;
    if (kind === undefined)
      throw new Error(`a real read key the model has no fact for: ${key}`);
    return m.fsNow(kind, key.slice(at + 1));
  };
}

/** How the model's run of one spec file in one step went. */
export type ModelStep = {
  spec: string;
  old: ModelRecord | undefined;
  rec: ModelRecord;
  /** The last run of the model's recorder, whose record the step keeps. */
  seen: Seen | undefined;
  results: Map<string, ModelResult>;
  run: 'full' | 'part';
  pin: boolean;
  /** Every recorder run of the step, in order: part runs before a fallback, completion rounds. */
  rounds: ModelRound[];
};

/** One run of the model's recorder, and the second pass the model made right after it. */
export type ModelRound = {
  selected: boolean;
  fileError?: string;
  seen: Seen;
  results: Map<string, ModelResult>;
  time: number;
  pass?: { time: number; tests: string[] };
};

export function modelRun(
  s: Sides,
  store: Store,
  rules: Rules,
  calls: Call[],
): {
  store: Store;
  steps: ModelStep[];
  decisions: Map<string, ModelDecision | 'file'>;
  distrust: boolean;
  report: Map<string, Map<string, ModelResult>>;
} {
  const decisions = new Map<string, ModelDecision | 'file'>();
  for (const spec of s.p.specs)
    decisions.set(spec, modelWhy(s.m, spec, store.get(spec)));
  calls.length = 0;
  const out = runCached(s.p, store, rules);
  const steps: ModelStep[] = [];
  for (const spec of s.p.specs) {
    const rounds: ModelRound[] = [];
    for (const c of calls) {
      if (c.spec !== spec) continue;
      if (isRecorder(c.probe)) {
        const seen = c.probe;
        rounds.push({
          selected: c.selected,
          ...(c.out.fileError === undefined
            ? {}
            : { fileError: c.out.fileError }),
          seen,
          results: new Map(
            c.out.tests.map((t) => [seen.ids.get(t.test.ordinal)!, t.result]),
          ),
          time: c.time,
        });
        continue;
      }
      const at = rounds[rounds.length - 1];
      if (!c.selected || c.collected === undefined || at === undefined)
        continue;
      const ids = testIds(s.m, c.collected);
      at.pass = {
        time: c.time,
        tests: c.out.tests.map((t) => ids.get(t.test.ordinal)!),
      };
    }
    const mine = calls.filter((c) => c.spec === spec && isRecorder(c.probe));
    const last = mine[mine.length - 1];
    const seen = last && isRecorder(last.probe) ? last.probe : undefined;
    const old = store.get(spec);
    const rec = out.store.get(spec)!;
    const results = new Map<string, ModelResult>();
    if (last && seen)
      for (const t of last.out.tests)
        results.set(seen.ids.get(t.test.ordinal)!, t.result);
    steps.push({
      spec,
      old,
      rec,
      seen,
      results,
      run: last?.selected ? 'part' : 'full',
      pin: rec.pinned && !(old?.pinned ?? false),
      rounds,
    });
  }
  const report = new Map(
    [...out.report].map(([spec, r]) => [spec, r.tests] as const),
  );
  return { store: out.store, steps, decisions, distrust: out.distrust, report };
}

/** Why the model's decision on the next program may turn on facts the real tool does not keep yet. */
export function turnsOnUnkept(
  now: ModelTree,
  next: ModelTree,
  store: Store,
  kept: ReadonlySet<Kept> = new Set(),
  entered?: Kept[],
): string | undefined {
  const enter = (k: Kept) => {
    if (entered !== undefined && !entered.includes(k)) entered.push(k);
  };
  if (now.envKey() !== next.envKey()) {
    if (!kept.has('environment')) return 'the environment key changed';
    enter('environment');
  }
  const deps = new Set(
    [
      ...Object.values(now.p.packages),
      ...Object.values(next.p.packages),
    ].flatMap((x) => x.deps),
  );
  for (const name of deps)
    if (
      JSON.stringify(now.p.packages[name]) !==
      JSON.stringify(next.p.packages[name])
    )
      return 'a package another package depends on changed (the real tree keys a package by itself)';
  for (const rec of store.values()) {
    if (rec.uncacheable) continue;
    const keys = [...rec.fs, ...Object.values(rec.tests).flatMap((t) => t.fs)];
    for (const key of keys) {
      const at = key.indexOf(':');
      const kind = key.slice(0, at) as 'file' | 'dir' | 'exists';
      const path = key.slice(at + 1);
      if (now.fsNow(kind, path) !== next.fsNow(kind, path)) {
        if (!kept.has('fs')) return 'a recorded fs fact changed';
        enter('fs');
      }
    }
  }
  return undefined;
}

/** Facts the real tool keeps since its reads recorder and environment key were wired: a history that turns on one stays in the comparison. */
export type Kept = 'environment' | 'fs';

export const KEPT: ReadonlySet<Kept> = new Set<Kept>(['environment', 'fs']);

/** Facts the record keeps that the recording has no field for. */
export function unkeptInRecord(rec: ModelRecord): string[] {
  const out: string[] = [];
  if (rec.fs.length > 0 || Object.values(rec.tests).some((t) => t.fs.length))
    out.push('fs');
  return out;
}

/** The record, or a test of it, reads the runner's own list of tests. */
const reflecting = (rec: ModelRecord) =>
  rec.reflects || Object.values(rec.tests).some((t) => t.reflects);

const bump = (m: Map<string, number>, k: string) =>
  m.set(k, (m.get(k) ?? 0) + 1);

const showTrip = (t: Tripped) =>
  `${t.guard} (keep ${t.keep}${t.pin ? ', pin' : ''}) ${JSON.stringify(t.about)}`;

/**
 * The real caller's second pass, run by the model's interpreter as the model's
 * own second pass runs: a fresh world, only the tests asked for selected.
 */
function secondPass(
  s: Sides,
  spec: string,
  ask: Confirm,
  time: number,
  rules: Rules,
): { again: Map<string, Result>; errored: boolean } {
  const want = new Set(ask.tests);
  let ids = new Map<number, string>();
  const out = runSpec(
    s.p,
    spec,
    { collected: (tests) => void (ids = testIds(s.m, tests)) },
    (t) => want.has(ids.get(t.ordinal)!),
    undefined,
    { time, partial: rules.partial },
  );
  return {
    again: new Map(
      out.tests.map((t) => [ids.get(t.test.ordinal)!, toResult(t.result)]),
    ),
    errored: out.fileError !== undefined,
  };
}

/** One part of a translated recording left out on purpose, to see the comparison go red. */
export type Spoil = 'fn' | 'access' | 'together' | undefined;

/**
 * What the model's recorder saw, in the real tree's ids. Every id that has
 * no counterpart in the real tree is listed: a translation that drops
 * nothing silently.
 */
export function toRecording(
  s: Sides,
  spec: string,
  seen: Seen,
  spoil?: Spoil,
  marker = true,
  reads = true,
): {
  recording: Recording;
  untranslated: string[];
  added: number;
  ranLoose: number;
} {
  const own = s.pairing.toOwn;
  const untranslated: string[] = [];
  const fns = (set: Iterable<string>) =>
    [...set].map((id) => {
      const real = own(id);
      if (!s.r.units.has(real)) untranslated.push(`fn ${id} -> ${real}`);
      return real;
    });
  const target = (mod: string) =>
    mod in s.p.modules || mod.startsWith('pkg:') ? mod : `missing:${mod}`;
  const accessKey = (key: string) => {
    if (key.startsWith('decl:')) return key;
    const real = own(key);
    if (![...s.r.suiteLocal.values()].includes(real))
      untranslated.push(`binding ${key} -> ${real}`);
    return real;
  };
  const accesses = (m: Map<string, Access>) => {
    const out: Record<string, Access> = {};
    for (const [k, a] of m) out[accessKey(k)] = { ...a };
    return out;
  };
  const cbOf = (c: Collected) => {
    const cb = c.fn ? s.m.regTest.get(c.fn) : undefined;
    return cb === undefined ? undefined : own(cb);
  };
  const tests: Record<string, TestRecording> = {};
  let added = 0;
  let ranLoose = 0;
  for (const id of seen.order) {
    const c = seen.info.get(id)!;
    const w = seen.tests.get(id);
    const cb = cbOf(c);
    // The real transform marks every callback at the entry of its body; the
    // model's runner fires no marker for its own call of the callback.
    const callback = c.fn ? s.m.fnUnit.get(c.fn) : undefined;
    const ran = w !== undefined && !c.skipped;
    const fired = w
      ? [
          ...w.fns,
          ...(marker && ran && callback !== undefined ? [callback] : []),
        ]
      : [];
    if (ran && callback !== undefined && !w.fns.has(callback)) added++;
    if (ran && cb === undefined) ranLoose++;
    const fsKeys = reads && w ? [...w.fs].map(realFsKey).sort() : [];
    tests[id] = {
      task: id,
      name: testName(c.path),
      suite: c.path.slice(0, -1),
      ...(cb === undefined ? {} : { cb }),
      window: w !== undefined,
      skipped: c.skipped,
      concurrent: c.concurrent,
      fns: w ? [...new Set(fns(fired))] : [],
      expands: w ? [...w.expands].map(target) : [],
      unnamed: false,
      access: w ? accesses(w.access) : {},
      timedOut: seen.timedOut.has(id),
      ...(fsKeys.length > 0 ? { fs: fsKeys } : {}),
      ...(w?.reflects ? { reflects: true as const } : {}),
    };
  }
  const hooks: Record<string, Record<string, Access>> = {};
  for (const [key, m] of seen.hooks) hooks[key] = accesses(m);
  const anchors: Record<string, string[]> = {};
  for (const [suite, cbs] of seen.anchors) anchors[suite] = cbs.map(own);
  const recording: Recording = {
    spec,
    tests,
    order: [...seen.order],
    fns: fns(seen.file.fns),
    expands: [...seen.file.expands].map(target),
    unnamed: false,
    dynRoots: [...seen.dynRoots].map(target),
    hooks,
    anchors,
    batches: seen.batches(),
    overlaps: seen.overlaps.map((x) => [...x]),
    stray: seen.stray,
    hooksOverlap: false,
    opaque: seen.opaque,
    loose: seen.loose(),
    bare: seen.bare,
    shared: seen.shared,
    lost: [],
    dropped: [],
    unplaced: [],
    notes: [],
    ...(reads && seen.file.fs.size > 0
      ? { fs: [...seen.file.fs].map(realFsKey).sort() }
      : {}),
    ...(seen.file.reflects ? { reflects: true as const } : {}),
  };
  if (spoil === 'fn') {
    const hit = Object.values(tests).find((t) => t.fns.length > 1);
    if (hit) hit.fns = hit.fns.slice(1);
    else recording.fns = recording.fns.slice(1);
  }
  if (spoil === 'access') {
    const hit = Object.values(tests).find((t) => Object.keys(t.access).length);
    if (hit) delete hit.access[Object.keys(hit.access)[0]!];
  }
  if (spoil === 'together') {
    recording.batches = recording.batches.slice(1);
    recording.overlaps = recording.overlaps.slice(1);
  }
  return { recording, untranslated, added, ranLoose };
}

/** The recording of a file that never reached its tests, as the real runner hands it to the record. */
const noRecording = (spec: string): Recording => ({
  spec,
  tests: {},
  order: [],
  fns: [],
  expands: [],
  unnamed: false,
  dynRoots: [],
  hooks: {},
  anchors: {},
  batches: [],
  overlaps: [],
  stray: false,
  hooksOverlap: false,
  opaque: false,
  loose: false,
  bare: 0,
  shared: false,
  lost: [],
  dropped: [],
  unplaced: [],
  notes: [],
});

export function toResult(r: ModelResult): Result {
  if (r.s !== 'fail') return { state: r.s, errors: [] };
  const name = r.kind === 'assert' ? 'AssertionError' : 'Error';
  return { state: 'fail', errors: [{ name, message: r.msg }] };
}

/** A decision as both sides can be read: test ids as recorded, registrations in the model's ids. */
export type Plain =
  | { file: string[] }
  | {
      reasons: Map<string, string[]>;
      /** The reasons as each side words them, for the message only. */
      raw: Map<string, string[]>;
      gone: Set<string>;
      fresh: Set<string>;
      stale: Set<string>;
    };

const MODEL_WORDS: Record<string, string> = {
  'always runs (marked)': 'marked',
  'its last result cannot be reused': 'not reusable',
  'a test it shares state with runs': 'shares',
  'the file runs as a whole': 'whole file',
};

export function plainModel(d: ModelDecision | 'file'): Plain {
  if (d === 'file') return { file: ['model'] };
  const reasons = new Map<string, string[]>();
  for (const [id, words] of d.reasons)
    reasons.set(
      id,
      [...new Set(words.map((w) => MODEL_WORDS[w] ?? 'changed'))].sort(),
    );
  return {
    reasons,
    raw: d.reasons,
    gone: new Set(d.gone),
    fresh: new Set(d.fresh),
    stale: new Set(d.stale),
  };
}

export function plainReal(
  d: Decision | { file: FileReason[] },
  now: Pairing,
  was?: Pairing,
): Plain {
  const pairing = {
    toModel: (id: string) => {
      const x = now.toModel(id);
      return x === unmissing(id) && was !== undefined && !OFF.has('old pairing')
        ? was.toModel(id)
        : x;
    },
  };
  if ('file' in d)
    return {
      file: d.file.map((r) =>
        JSON.stringify(
          r.kind === 'changed' ? { ...r, unit: pairing.toModel(r.unit) } : r,
        ),
      ),
    };
  const reasons = new Map<string, string[]>();
  for (const [id, rs] of Object.entries(d.reasons))
    reasons.set(
      id,
      [
        ...new Set(rs.map((r) => (r.kind === 'order' ? 'shares' : r.kind))),
      ].sort(),
    );
  const raw = new Map(
    Object.entries(d.reasons).map(([id, rs]) => [
      id,
      rs.map((r) =>
        r.kind === 'changed'
          ? `changed ${pairing.toModel(r.unit)}`
          : JSON.stringify(r),
      ),
    ]),
  );
  return {
    reasons,
    raw,
    gone: new Set(d.gone),
    fresh: new Set(
      d.fresh.map((x) => (x === SUITES_CHANGED ? x : pairing.toModel(x))),
    ),
    stale: new Set(d.stale),
  };
}

/** One difference between the two sides. `unsound`: the real side runs less. */
export type Diff = {
  kind:
    | 'unsound'
    | 'coarser'
    | 'reason'
    | 'threw'
    | 'allowed'
    | 'loose ran'
    | 'loose never ran';
  what: string;
};

const minus = <T>(a: Iterable<T>, b: Set<T> | Map<T, unknown>) =>
  [...a].filter((x) => !b.has(x));

export function compareDecision(m: Plain, r: Plain): Diff[] {
  const out: Diff[] = [];
  if ('file' in m || 'file' in r) {
    if ('file' in m && !('file' in r))
      out.push({
        kind: 'unsound',
        what: 'the model runs the whole file, the real side decides per test',
      });
    if ('file' in r && !('file' in m))
      out.push({
        kind: 'coarser',
        what: `the real side runs the whole file: ${r.file.join(' ')}`,
      });
    return out;
  }
  if ('file' in r) return out;
  const sets = [
    ['a reason', [...m.reasons.keys()], [...r.reasons.keys()]],
    ['gone', [...m.gone], [...r.gone]],
    ['fresh', [...m.fresh], [...r.fresh]],
    ['stale', [...m.stale], [...r.stale]],
  ] as const;
  for (const [what, a, b] of sets) {
    const less = minus(a, new Set(b));
    const more = minus(b, new Set(a));
    if (less.length)
      out.push({
        kind: 'unsound',
        what: `${what}: only the model has ${JSON.stringify(less)}`,
      });
    if (more.length)
      out.push({
        kind: 'coarser',
        what: `${what}: only the real side has ${JSON.stringify(more)}`,
      });
  }
  for (const [id, a] of m.reasons) {
    const b = r.reasons.get(id);
    if (b && JSON.stringify(a) !== JSON.stringify(b))
      out.push({
        kind: 'reason',
        what: `${id}: model ${a.join(',')}, real ${b.join(',')}`,
      });
  }
  return out;
}

/** What a record says about the next decision: its groups, whether it is whole-file, which results stand. */
export function compareRecord(
  m: ModelRecord,
  r: RealRecord | undefined,
): Diff[] {
  const out: Diff[] = [];
  if (r !== undefined) {
    const less = minus(m.flaky, new Set(r.flaky));
    const more = minus(r.flaky, new Set(m.flaky));
    if (less.length)
      out.push({
        kind: 'unsound',
        what: `flaky in the model only: ${JSON.stringify(less)}`,
      });
    if (more.length)
      out.push({
        kind: 'coarser',
        what: `flaky on the real side only: ${JSON.stringify(more)}`,
      });
  }
  if (r !== undefined && m.pinned && !r.pinned)
    out.push({ kind: 'unsound', what: 'pinned in the model only' });
  if (r !== undefined && r.pinned && !m.pinned)
    out.push({ kind: 'coarser', what: 'pinned on the real side only' });
  if (m.uncacheable) {
    if (r !== undefined && !r.uncacheable)
      out.push({
        kind: 'unsound',
        what: 'the model keeps no record, the real side does',
      });
    return out;
  }
  if (r === undefined || r.uncacheable)
    return [...out, { kind: 'coarser', what: 'the real side keeps no record' }];
  if (m.wholeFile && !r.wholeFile)
    out.push({ kind: 'unsound', what: 'whole-file in the model only' });
  if (r.wholeFile && !m.wholeFile)
    out.push({ kind: 'coarser', what: 'whole-file on the real side only' });
  const reusable = (tests: Record<string, { result?: unknown }>) =>
    new Set(Object.entries(tests).flatMap(([id, t]) => (t.result ? [id] : [])));
  const a = reusable(m.tests);
  const b = reusable(r.tests);
  const less = minus(a, b);
  const more = minus(b, a);
  if (more.length)
    out.push({
      kind: 'unsound',
      what: `reusable on the real side only: ${JSON.stringify(more)}`,
    });
  if (less.length)
    out.push({
      kind: 'coarser',
      what: `reusable in the model only: ${JSON.stringify(less)}`,
    });
  if (
    JSON.stringify(Object.keys(m.tests).sort()) !==
    JSON.stringify(Object.keys(r.tests).sort())
  )
    out.push({
      kind: 'unsound',
      what: `recorded tests: model ${JSON.stringify(Object.keys(m.tests).sort())}, real ${JSON.stringify(Object.keys(r.tests).sort())}`,
    });
  const groupOf = (groups: string[][]) => {
    const at = new Map<string, number>();
    groups.forEach((g, n) => g.forEach((id) => at.set(id, n)));
    return at;
  };
  const gm = groupOf(m.groups);
  const gr = groupOf(r.groups);
  for (const g of m.groups) {
    const homes = new Set(g.map((id) => gr.get(id)));
    if (homes.size !== 1 || homes.has(undefined))
      out.push({
        kind: 'unsound',
        what: `the model's group ${JSON.stringify(g)} is split on the real side`,
      });
  }
  for (const g of r.groups) {
    const homes = new Set(g.map((id) => gm.get(id) ?? `alone ${id}`));
    if (homes.size > 1)
      out.push({
        kind: 'coarser',
        what: `the real group ${JSON.stringify(g)} joins what the model keeps apart`,
      });
  }
  return out;
}

/** `pass`: the real side's second pass left out; `reflects`: the recording carries no reflection. */
export type Spoiler = Spoil | 'why' | 'pass' | 'reflects';

/** One finding of a history: where it is and both sides. */
export type Finding = Diff & {
  where: string;
  step: number;
  spec: string;
  model: string;
  real: string;
};

export type History = {
  steps: number;
  compared: number;
  out?: string;
  /** The kinds of history left out before the real tool kept their facts that this one went through, in the order it met them. */
  entered: Kept[];
  findings: Finding[];
  untranslated: string[];
  unkept: Map<string, number>;
  /** How often the real side's second pass, its flips, guards and reruns, and reflecting records were met. */
  exercised: Map<string, number>;
  /** Tied tests the model and the real record give the same own unit, and those they do not. */
  tied: { same: number; differ: string[] };
  marker: { added: number; ranLoose: number };
};

const showPlain = (d: Plain) =>
  JSON.stringify(d, (_k, v: unknown) =>
    v instanceof Map
      ? Object.fromEntries(v)
      : v instanceof Set
        ? [...v].sort()
        : v,
  );

const showRecord = (r: ModelRecord | RealRecord | undefined) =>
  r === undefined
    ? 'none'
    : JSON.stringify({
        wholeFile: r.wholeFile,
        groups: r.groups,
        reusable: Object.keys(r.tests).filter((id) => r.tests[id]!.result),
        order: r.order,
      });

/**
 * One program and its edits, run by the model with the store carried, and
 * the same runs handed to the real record and decision.
 */
export function history(
  programs: Program[],
  rules: Rules,
  calls: Call[],
  outOfDomain: (p: Program) => string | undefined,
  spoil?: Spoiler,
  trace?: (what: string, x: unknown) => void,
  marker = true,
  kept: ReadonlySet<Kept> = KEPT,
): History {
  const h: History = {
    steps: 0,
    compared: 0,
    entered: [],
    findings: [],
    untranslated: [],
    unkept: new Map(),
    exercised: new Map(),
    tied: { same: 0, differ: [] },
    marker: { added: 0, ranLoose: 0 },
  };
  const ran = new Map<string, Set<string>>();
  let store: Store = new Map();
  let real = new Map<string, RealRecord | undefined>();
  const madeIn = new Map<string, Sides>();
  let prev: Sides | undefined;
  for (let i = 0; i < programs.length; i++) {
    const p = programs[i]!;
    const why = outOfDomain(p);
    if (why !== undefined) return { ...h, out: why };
    const s = sides(p, rules);
    trace?.(`step ${i} program`, p);
    if (s.pairing.problems.length)
      return { ...h, out: 'the registrations do not pair' };
    if (prev) {
      const unkept = turnsOnUnkept(prev.m, s.m, store, kept, h.entered);
      if (unkept !== undefined) return { ...h, out: unkept };
    }
    const run = modelRun(s, store, rules, calls);
    if (run.distrust) return { ...h, out: 'the canary fired' };
    h.steps++;
    const decided = new Map<string, Decision | { file: FileReason[] }>();
    for (const spec of p.specs) {
      const d = realWhy(
        s.r,
        spec,
        real.get(spec),
        undefined,
        false,
        kept.has('fs') ? fsOf(s.m) : undefined,
      );
      decided.set(spec, d);
      const r =
        spoil === 'why' && !('file' in d)
          ? plainReal(
              { reasons: {}, gone: [], fresh: [], stale: [] },
              s.pairing,
            )
          : plainReal(d, s.pairing, madeIn.get(spec)?.pairing);
      const m = plainModel(run.decisions.get(spec)!);
      h.compared++;
      const was = store.get(spec);
      trace?.(`step ${i} ${spec} model record`, was);
      trace?.(`step ${i} ${spec} real record`, real.get(spec));
      if (was !== undefined && reflecting(was)) bump(h.exercised, 'reflects');
      const named =
        i > 0
          ? (allowedChange(programs.slice(0, i + 1), m, r) ??
            (packagePlaceOnly(madeIn.get(spec), s, spec, real.get(spec), r)
              ? PACKAGE_PLACE
              : headMarkOnly(p, spec, r)
                ? FILE_MARK
                : undefined))
          : undefined;
      const loose = looseCase(
        spec,
        m,
        r,
        was,
        real.get(spec),
        ran.get(spec),
        run,
      );
      for (const diff of compareDecision(m, r))
        h.findings.push({
          ...diff,
          kind:
            named !== undefined && diff.kind === 'coarser'
              ? 'allowed'
              : loose !== undefined && diff.kind === 'unsound'
                ? loose.kind
                : diff.kind,
          ...(loose !== undefined && diff.kind === 'unsound'
            ? { what: `${diff.what}; ${loose.what}` }
            : {}),
          ...(named !== undefined && diff.kind === 'coarser'
            ? { what: `${named}: ${diff.what}` }
            : {}),
          where: 'decision',
          step: i,
          spec,
          model: showPlain(m),
          real: showPlain(r),
        });
    }
    for (const spec of p.specs)
      trace?.(`step ${i} ${spec} model record after`, run.store.get(spec));
    if (h.findings.some((f) => f.kind === 'loose never ran'))
      return { ...h, out: 'a test from no registration that never ran' };
    if (h.findings.some((f) => f.kind !== 'reason' && f.kind !== 'allowed'))
      return { ...h, out: 'a difference (the history stops at it)' };
    if (h.findings.some((f) => f.kind === 'allowed'))
      return {
        ...h,
        out: 'an allowed coarser decision (the history stops at it)',
      };
    const next = new Map<string, RealRecord | undefined>();
    const fs = kept.has('fs') ? fsOf(s.m) : undefined;
    const passWithNoTests = p.config.includes('passWithNoTests');
    for (const st of run.steps) {
      for (const u of unkeptInRecord(st.rec))
        h.unkept.set(u, (h.unkept.get(u) ?? 0) + 1);
      if (!st.seen) {
        next.set(st.spec, real.get(st.spec));
        continue;
      }
      const spec = st.spec;
      const old = real.get(spec);
      const finding = (
        diff: Diff,
        where: string,
        model: string,
        realSide: string,
      ) =>
        h.findings.push({
          ...diff,
          where,
          step: i,
          spec,
          model,
          real: realSide,
        });
      const translate = (round: ModelRound) => {
        const t = toRecording(
          s,
          spec,
          round.seen,
          spoil === 'why' || spoil === 'pass' || spoil === 'reflects'
            ? undefined
            : spoil,
          marker,
          kept.has('fs'),
        );
        if (spoil === 'reflects') {
          delete (t.recording as { reflects?: true }).reflects;
          for (const x of Object.values(t.recording.tests))
            delete (x as { reflects?: true }).reflects;
        }
        if (t.untranslated.length) h.untranslated.push(...t.untranslated);
        return {
          ...t,
          results: new Map(
            [...round.results].map(([id, x]) => [id, toResult(x)] as const),
          ),
        };
      };
      const making =
        (
          recording: Recording,
          results: Map<string, Result>,
          from: RealRecord | undefined,
          how: { run: 'full' | 'part'; pin: boolean },
        ) =>
        (settle: Settle) =>
          realRecord(
            s.r,
            spec,
            recording,
            results,
            from,
            i,
            how,
            undefined,
            false,
            fs,
            undefined,
            settle,
          );
      /** The real caller's steps 1 to 5 of the second pass, its pass run by the model's interpreter. */
      const settled = (
        round: ModelRound,
        recording: Recording,
        results: Map<string, Result>,
        make: (settle: Settle) => RealRecord,
        own = false,
      ): { rec: RealRecord; slot: number } => {
        const first = make({});
        const ask = toConfirm(s.r, spec, recording, results, first);
        const model = round.pass?.tests ?? [];
        const asked = ask?.tests ?? [];
        const less = minus(model, new Set(asked));
        const more = minus(asked, new Set(model));
        const show = () => `asked ${JSON.stringify(model)}`;
        const showReal = () =>
          `asked ${JSON.stringify(asked)}, failed ${JSON.stringify(ask?.failed ?? [])}`;
        if (less.length)
          finding(
            {
              kind: 'unsound',
              what: `the second pass: only the model runs ${JSON.stringify(less)}`,
            },
            'confirm',
            show(),
            showReal(),
          );
        const completed = own && !OFF.has('completion');
        if (more.length)
          finding(
            {
              kind: completed ? 'allowed' : 'coarser',
              what: `${completed ? `${COMPLETED_IN_FULL}: ` : ''}the second pass: only the real side runs ${JSON.stringify(more)}`,
            },
            'confirm',
            show(),
            showReal(),
          );
        if (ask === undefined) return { rec: first, slot: round.time + 1 };
        bump(h.exercised, 'second pass');
        const time = round.pass?.time ?? round.time + 1;
        if (spoil === 'pass') return { rec: first, slot: time + 1 };
        const got = secondPass(s, spec, ask, time, rules);
        const confirmed = confirmation(ask, results, got.again, got.errored);
        if (confirmed.repeated.length) bump(h.exercised, 'repeated');
        if (confirmed.flipped.length) bump(h.exercised, 'flipped');
        return { rec: make({ confirmed }), slot: time + 1 };
      };
      const last = st.rounds[st.rounds.length - 1]!;
      trace?.(
        `step ${i} ${spec} model rounds`,
        st.rounds.map((x) => ({
          selected: x.selected,
          fileError: x.fileError,
          time: x.time,
          results: Object.fromEntries(x.results),
          pass: x.pass,
        })),
      );
      const stop = (
        kind: 'unsound' | 'coarser',
        what: string,
        where: string,
        model: string,
        realSide: string,
      ): History => {
        finding({ kind, what }, where, model, realSide);
        return { ...h, out: 'a difference (the history stops at it)' };
      };
      /**
       * A full run of the file by the model's interpreter, as the real side's
       * full run in this invocation; its second pass is held to the one the
       * model made after its last run.
       */
      const fullBy = (time: number): ModelRound => {
        const from = calls.length;
        runCached({ ...p, specs: [spec] }, new Map(), rules, {
          clock: { now: time },
        });
        const c = calls
          .slice(from)
          .find((x) => x.spec === spec && isRecorder(x.probe))!;
        const seen = c.probe as Probe & Seen;
        bump(h.exercised, 'full run of the real side');
        return {
          selected: false,
          ...(c.out.fileError === undefined
            ? {}
            : { fileError: c.out.fileError }),
          seen,
          results: new Map(
            c.out.tests.map((t) => [seen.ids.get(t.test.ordinal)!, t.result]),
          ),
          time,
          ...(last.pass === undefined ? {} : { pass: last.pass }),
        };
      };
      let made: RealRecord | undefined;
      let final = last;
      try {
        let full:
          | { round: ModelRound; from?: RealRecord; pin: boolean; own?: true }
          | undefined;
        const first = st.rounds[0]!;
        if (!first.selected) full = { round: last, from: old, pin: false };
        else if (first.fileError !== undefined) {
          if (last.selected)
            throw new Error(
              'a run in part that raised, with no full run after it',
            );
          full = { round: last, from: old, pin: true };
        } else {
          const d = decided.get(spec)!;
          if ('file' in d || old === undefined)
            throw new Error(
              'a run in part the real side decides as a whole file',
            );
          const t = translate(first);
          if (t.untranslated.length)
            return { ...h, out: 'an id with no counterpart in the real tree' };
          const make = making(t.recording, t.results, old, {
            run: 'part',
            pin: false,
          });
          const part = make({});
          const tripped = guard({
            old,
            why: d,
            recording: t.recording,
            results: t.results,
            errored: false,
            rec: part,
            wholeFile: false,
            passWithNoTests,
          });
          const completed = st.rounds.length > 1;
          if (tripped !== undefined) {
            bump(h.exercised, `guard ${tripped.guard}`);
            if (!completed)
              return stop(
                'coarser',
                `the real side runs the file in full after its run in part: ${showTrip(tripped)}`,
                'guard',
                'the run in part stands',
                showRecord(part),
              );
            full = {
              round: last.selected ? fullBy(first.time + 1) : last,
              from: tripped.keep === 'old' ? old : part,
              pin: tripped.pin,
              ...(last.selected ? { own: true as const } : {}),
            };
          } else {
            if (completed && st.rounds[1]!.selected)
              return stop(
                'unsound',
                'the model runs more of the file in this invocation, the real side keeps its run in part',
                'guard',
                showRecord(st.rec),
                showRecord(part),
              );
            const done = settled(first, t.recording, t.results, make);
            const again = rerun({
              rec: done.rec,
              recording: t.recording,
              results: t.results,
              wholeFile: false,
            });
            if (again === undefined && completed)
              return stop(
                'unsound',
                'the model runs the file again in full after its run in part, the real side keeps the run in part',
                'rerun',
                showRecord(st.rec),
                showRecord(done.rec),
              );
            if (again !== undefined && !completed)
              return stop(
                'coarser',
                `the real side runs the file again in full: ${showTrip(again)}`,
                'rerun',
                'the run in part stands',
                showRecord(done.rec),
              );
            if (again === undefined) made = done.rec;
            else {
              bump(h.exercised, 'rerun');
              full = {
                round: last.selected ? fullBy(done.slot) : last,
                from: done.rec,
                pin: false,
                ...(last.selected ? { own: true as const } : {}),
              };
            }
          }
        }
        if (full !== undefined) {
          final = full.round;
          if (full.round.fileError !== undefined) {
            made = {
              ...realRecord(
                s.r,
                spec,
                noRecording(spec),
                new Map(),
                full.from,
                i,
                { run: 'full', pin: full.pin },
                undefined,
                false,
              ),
              uncacheable: true,
            };
          } else {
            const t = translate(full.round);
            if (t.untranslated.length)
              return {
                ...h,
                out: 'an id with no counterpart in the real tree',
              };
            made = settled(
              full.round,
              t.recording,
              t.results,
              making(t.recording, t.results, full.from, {
                run: 'full',
                pin: full.pin,
              }),
              full.own,
            ).rec;
          }
        }
      } catch (error) {
        finding(
          { kind: 'threw', what: String(error) },
          'record',
          `${st.run} run`,
          showRecord(old),
        );
        return { ...h, out: 'the real record threw' };
      }
      if (made === undefined) throw new Error('no real record was made');
      const rec = made;
      if (rec.uncacheable) {
        ran.delete(spec);
        next.set(spec, rec);
        madeIn.set(spec, s);
        for (const diff of compareRecord(st.rec, rec))
          finding(diff, 'record', showRecord(st.rec), showRecord(rec));
        continue;
      }
      trace?.(
        `step ${i} ${spec} real final run`,
        final === last ? "the model's last" : 'its own',
      );
      const t = toRecording(
        s,
        spec,
        st.seen,
        undefined,
        marker,
        kept.has('fs'),
      );
      h.marker.added += t.added;
      h.marker.ranLoose += t.ranLoose;
      if (rec.flaky.length > (old?.flaky.length ?? 0))
        bump(h.exercised, 'flaky');
      trace?.(`step ${i} ${spec} real record after`, rec);
      next.set(spec, rec);
      madeIn.set(spec, s);
      const had =
        st.run === 'full'
          ? new Set<string>()
          : (ran.get(spec) ?? new Set<string>());
      for (const id of st.seen.order) {
        const c = st.seen.info.get(id)!;
        const cb = c.fn ? s.m.regTest.get(c.fn) : undefined;
        if (cb !== undefined && c.skipped && !had.has(id)) {
          if (cb === s.m.fnUnit.get(c.fn!)) h.tied.same++;
          else h.tied.differ.push(`${spec} ${id}`);
        }
      }
      for (const id of st.seen.order)
        if (st.seen.tests.has(id) && !st.seen.info.get(id)!.skipped)
          had.add(id);
      ran.set(spec, had);
      for (const diff of compareRecord(st.rec, rec))
        finding(diff, 'record', showRecord(st.rec), showRecord(rec));
    }
    if (h.findings.some((f) => f.kind !== 'reason' && f.kind !== 'allowed'))
      return { ...h, out: 'a difference (the history stops at it)' };
    if (h.findings.some((f) => f.kind === 'allowed'))
      return {
        ...h,
        out: 'an allowed coarser record (the history stops at it)',
      };
    store = run.store;
    real = next;
    prev = s;
  }
  return h;
}

const moduleOf = (id: string): string => {
  const rest = id.slice(id.indexOf(':') + 1);
  const at = rest.indexOf('#');
  return at < 0 ? rest : rest.slice(0, at);
};

/**
 * The places where the real tree is allowed to be coarser than the model,
 * each named: the file mark also stands in the first item's text, and a
 * class whose imported base is decorated is a statement.
 */
export type Allowance = {
  name: string;
  modules: Set<string>;
  ids?: Set<string>;
};

const itemIds = (path: string, i: Item): string[] =>
  i.t === 'decl' || i.t === 'func' || i.t === 'class'
    ? [`decl:${path}#${i.name}`]
    : i.t === 'import' || i.t === 'importNs'
      ? [`imp:${path}#${i.local}`]
      : i.t === 'reexport'
        ? [`rex:${path}#${i.exported}`]
        : i.t === 'exportAll'
          ? [`xall:${path}#${i.from}`]
          : [];

/**
 * A parameter default the recorder cannot mark is written whole in its
 * function's shape: every default of a function written in place as a call
 * argument or as a property value of an object literal, or whose first
 * parameter is an object pattern; a default whose target is a pattern; a
 * default that is an anonymous function. Per function (by the model's unit
 * id), the writing of each such default, and the unit whose text holds the
 * function's shape.
 */
function unmarked(
  p: Program,
): Map<string, { holder: string; defs: (string | undefined)[] }> {
  const m = new ModelTree(p, RULES);
  const out = new Map<
    string,
    { holder: string; defs: (string | undefined)[] }
  >();
  const visit = (
    at: unknown,
    holder: string,
    place: 'argument' | 'property' | 'other',
  ): void => {
    if (Array.isArray(at)) return at.forEach((x) => visit(x, holder, place));
    if (typeof at !== 'object' || at === null) return;
    const node = at as Record<string, unknown>;
    if (node['t'] === 'fn') {
      const f = node as unknown as FnExpr;
      const own = m.fnUnit.get(f);
      const asText = place !== 'other' || f.params[0]?.pattern !== undefined;
      if (own !== undefined)
        out.set(own, {
          holder,
          defs: f.params.map((q) =>
            q.def !== undefined &&
            (asText ||
              q.pattern !== undefined ||
              (q.def.t === 'fn' && q.def.name === undefined))
              ? JSON.stringify(q.def)
              : undefined,
          ),
        });
      const inner = own ?? holder;
      for (const q of f.params) visit(q.def, inner, 'other');
      visit(f.body, inner, 'other');
      return;
    }
    if (node['t'] === 'call') {
      visit(node['fn'], holder, 'other');
      visit(node['args'], holder, 'argument');
      return;
    }
    if (node['t'] === 'obj') {
      for (const prop of node['props'] as { value: unknown }[])
        visit(prop.value, holder, 'property');
      return;
    }
    for (const [key, x] of Object.entries(node))
      if (key !== 'uid') visit(x, holder, 'other');
  };
  for (const mod of Object.values(p.modules))
    for (const i of mod.items) {
      const holder =
        i.t === 'decl' || i.t === 'func' || i.t === 'class'
          ? `decl:${mod.path}#${i.name}`
          : `statements:${mod.path}`;
      if (i.t === 'class') {
        for (const x of [...i.statics, ...i.fields])
          visit(x.value, holder, 'other');
        for (const x of i.methods) visit(x.fn, holder, 'other');
        if (i.ctor) visit(i.ctor, holder, 'other');
      } else visit(i, holder, 'other');
    }
  return out;
}

/** The units whose text holds the shape of a function one of whose unmarkable defaults the edit changed. */
function unmarkedChanges(p0: Program, p1: Program): Set<string> {
  const a = unmarked(p0);
  const b = unmarked(p1);
  const out = new Set<string>();
  for (const [id, x] of a) {
    const y = b.get(id);
    if (!y || x.holder !== y.holder) continue;
    if (
      x.defs.some(
        (d, n) => d !== undefined && y.defs[n] !== undefined && d !== y.defs[n],
      )
    )
      out.add(x.holder);
  }
  return out;
}

export function allowances(...ps: Program[]): Allowance[] {
  const mark = new Set<string>();
  const decorated = new Set<string>();
  const decoratedClass = (
    p: Program,
    path: string,
    name: string,
    n = 0,
  ): boolean => {
    if (n > 8) return false;
    for (const i of p.modules[path]?.items ?? []) {
      if (i.t === 'class' && i.name === name && i.exported)
        return i.decorated === true;
      if (i.t === 'reexport' && i.exported === name)
        return decoratedClass(p, i.from, i.imported, n + 1);
    }
    return (p.modules[path]?.items ?? []).some(
      (i) => i.t === 'exportAll' && decoratedClass(p, i.from, name, n + 1),
    );
  };
  for (const p of ps)
    for (const m of Object.values(p.modules)) {
      const head = m.items[0];
      if (head && (m.always || (head.t === 'stmt' && head.always === true))) {
        itemIds(m.path, head).forEach((x) => mark.add(x));
        mark.add(`file:${m.path}`);
      }
      const imports = new Map(
        m.items.flatMap((i) =>
          i.t === 'import' && !i.typeOnly ? [[i.local, i] as const] : [],
        ),
      );
      m.items.forEach((i, n) => {
        if (i.t !== 'class' || i.base === undefined) return;
        const via = imports.get(i.base);
        const local = m.items.find((j) => j.t === 'class' && j.name === i.base);
        const base = via
          ? decoratedClass(p, via.from, via.imported)
          : local?.t === 'class' && local.decorated === true;
        if (!base) return;
        for (const later of m.items.slice(n))
          if (later.t === 'decl' || later.t === 'class')
            decorated.add(`decl:${m.path}#${later.name}`);
        decorated.add(`load:${m.path}`);
        decorated.add(`statements:${m.path}`);
      });
    }
  const ctors = new Set<string>();
  const [first, ...rest] = ps;
  for (const p of ps)
    for (const m of Object.values(p.modules))
      for (const i of m.items) {
        if (i.t !== 'class' || !i.ctor) continue;
        const flips = [first, ...rest].some((q) =>
          q?.modules[m.path]?.items.some(
            (j) =>
              j.t === 'class' &&
              j.name === i.name &&
              (j.decorated === true) !== (i.decorated === true),
          ),
        );
        if (flips) ctors.add(`fn:${m.path}#${i.name}.constructor`);
      }
  return [
    { name: 'file mark', modules: new Set(), ids: mark },
    { name: 'decorated base', modules: new Set(), ids: decorated },
    {
      name: 'a changed default the recorder cannot mark',
      modules: new Set(),
      ids: ps.length === 2 ? unmarkedChanges(ps[0]!, ps[1]!) : new Set(),
    },
    {
      name: 'constructor of a class that gains or loses a decorator',
      modules: new Set(),
      ids: ctors,
    },
  ];
}

export const allowedFor = (as: Allowance[], id: string) =>
  as.find((a) => a.modules.has(moduleOf(id)) || a.ids?.has(id) === true)?.name;

const unitsOf = (d: Plain): Set<string> => {
  if ('file' in d)
    return new Set(
      d.file.flatMap((x) => {
        if (!x.startsWith('{')) return [];
        const r = JSON.parse(x) as FileReason;
        return r.kind === 'changed'
          ? [r.unit]
          : r.kind === 'statement'
            ? [`statements:${r.module}`]
            : [];
      }),
    );
  return new Set(
    [...d.raw.values()]
      .flat()
      .flatMap((w) =>
        w.startsWith('changed ')
          ? [w.slice(8)]
          : w.startsWith('{') || w in MODEL_WORDS
            ? []
            : [w],
      ),
  );
};

export const BECAME_WATCHED = 'a binding that became watched';

/**
 * The real side records reads of a binding only while some code writes it, so
 * a binding's being watched is part of its fact there; the model records
 * every access always. The units whose real fact carries a flag that differs
 * between two programs, in the model's ids: each declaration that gained or
 * lost its last writer, and for a module's object the module's exports and
 * export links.
 */
function watchedFlips(p0: Program, p1: Program): Set<string> {
  const a = sides(p0, RULES);
  const b = sides(p1, RULES);
  const was = a.r.watchedSet();
  const now = b.r.watchedSet();
  const flipped = [
    ...[...was].filter((x) => !now.has(x)),
    ...[...now].filter((x) => !was.has(x)),
  ];
  const out = new Set<string>();
  const add = (id: string) => {
    out.add(a.pairing.toModel(id));
    out.add(b.pairing.toModel(id));
  };
  for (const id of flipped) {
    if (!id.endsWith('#*')) {
      add(id);
      continue;
    }
    const mod = id.slice('decl:'.length, -2);
    add(`exports:${mod}`);
    for (const t of [a.r, b.r])
      for (const unit of t.units.keys())
        if (unit.startsWith(`xall:${mod}#`) || unit.startsWith(`rex:${mod}#`))
          add(unit);
  }
  return out;
}

export const UNEXPORTED =
  'a name that resolves to no export reads its module’s export set';

/**
 * The modules a reader reaches through a name that resolves to no export,
 * by the rule of the tree parity's allowance of the same name: the module
 * parses, has no `export *`, and its export names lack the name an `import`
 * (not type-only) or a `reexport` names, or a member read `ns.name` of a
 * namespace import of it reads.
 */
function unexportedModules(m: ModelTree, p: Program): Set<string> {
  const none = (from: string, name: string) => {
    const mod = p.modules[from];
    return (
      mod !== undefined &&
      !unparsable(mod) &&
      !mod.items.some((i) => i.t === 'exportAll') &&
      !m.exportNames(from).includes(name)
    );
  };
  const out = new Set<string>();
  for (const mod of Object.values(p.modules)) {
    if (unparsable(mod)) continue;
    const spaces = new Map<string, string>();
    const tops = new Set<string>();
    for (const i of mod.items) {
      if (i.t === 'import' && !i.typeOnly && none(i.from, i.imported))
        out.add(i.from);
      if (i.t === 'reexport' && none(i.from, i.imported)) out.add(i.from);
      if (i.t === 'importNs') spaces.set(i.local, i.from);
      if (i.t === 'decl' || i.t === 'func' || i.t === 'class') tops.add(i.name);
    }
    if (spaces.size === 0) continue;
    const visit = (at: unknown): void => {
      if (Array.isArray(at)) return at.forEach(visit);
      if (typeof at !== 'object' || at === null) return;
      const node = at as Record<string, unknown>;
      const of = node['of'] as Record<string, unknown> | undefined;
      if (node['t'] === 'get' && of?.['t'] === 'ref') {
        const name = String(of['name']);
        const from = spaces.get(name);
        if (
          from !== undefined &&
          !tops.has(name) &&
          none(from, String(node['prop']))
        )
          out.add(from);
      }
      for (const [key, x] of Object.entries(node)) if (key !== 'uid') visit(x);
    };
    mod.items.forEach(visit);
  }
  return out;
}

/**
 * The units the real tree reaches through the edge of a name that resolves
 * to no export, in the model's ids: for each module the rule covers in a
 * program, every key of its namespace expansion in the real tree, `exports:`
 * of the module first among them.
 */
function unexportedUnits(p: Program): Set<string> {
  const s = sides(p, RULES);
  const out = new Set<string>();
  for (const mod of unexportedModules(s.m, p))
    for (const id of s.r.closure([], [mod], []).keys())
      out.add(s.pairing.toModel(id));
  return out;
}

/**
 * The name of the allowance a coarser real decision rests on: every unit
 * the real side calls changed and the model does not is one the real tree
 * is allowed to see change.
 */
function allowedChange(
  programs: Program[],
  m: Plain,
  r: Plain,
): string | undefined {
  const extra = [...unitsOf(r)].filter((u) => !unitsOf(m).has(u));
  if (extra.length > 0) {
    const as = programs.slice(1).flatMap((p, n) => allowances(programs[n]!, p));
    const names = extra.map(
      (u) =>
        allowedFor(as, u) ?? allowedFor(as, u.replace(/^statements:/, 'load:')),
    );
    if (names.every((x) => x !== undefined)) return names[0];
  }
  const units = 'file' in r && !('file' in m) ? changedOnly(r.file) : extra;
  if (units !== undefined && units.length > 0) {
    const flips = programs
      .slice(1)
      .map((p, n) => watchedFlips(programs[n]!, p));
    if (units.every((u) => flips.some((f) => f.has(u)))) return BECAME_WATCHED;
  }
  return unexportedOnly(programs, m, r) ? UNEXPORTED : undefined;
}

/** The units of one test's reasons as either side words them. */
const testUnits = (words: string[] | undefined): Set<string> =>
  new Set(
    (words ?? []).flatMap((w) =>
      w.startsWith('changed ')
        ? [w.slice(8)]
        : w.startsWith('{') || w in MODEL_WORDS
          ? []
          : [w],
    ),
  );

/**
 * Every unit a coarser real answer rests on and the model's does not, test by
 * test (or, for a whole-file answer the model does not give, every unit of
 * it), lies in what some program of the history reaches through the edge of
 * a name that resolves to no export; and there is such a unit.
 */
function unexportedOnly(programs: Program[], m: Plain, r: Plain): boolean {
  let units: string[];
  if ('file' in r) {
    if ('file' in m) return false;
    const changed = changedOnly(r.file);
    if (changed === undefined) return false;
    units = changed;
  } else {
    if ('file' in m) return false;
    units = [...r.raw].flatMap(([id, words]) => {
      const model = testUnits(m.raw.get(id));
      return [...testUnits(words)].filter((u) => !model.has(u));
    });
  }
  if (units.length === 0) return false;
  const reached = programs.map(unexportedUnits);
  return units.every((u) => reached.some((x) => x.has(u)));
}

/** The units of a whole-file decision when every reason of it is a changed unit; otherwise none. */
const changedOnly = (file: string[]): string[] | undefined => {
  const out: string[] = [];
  for (const x of file) {
    if (!x.startsWith('{')) return undefined;
    const r = JSON.parse(x) as FileReason;
    if (r.kind !== 'changed') return undefined;
    out.push(r.unit);
  }
  return out;
};

/** Allowances and translations switched off by name, to see the comparison go red without them. */
export const OFF = new Set<string>();

export const COMPLETED_IN_FULL =
  'the real side completes a group by a run of the whole file, the model by a run in part';

export const FILE_MARK =
  'a mark above the first statement of a spec file is the file’s';

/**
 * The real side runs the whole file as marked where the model's mark sits on
 * the registration that is the spec file's first statement: written above the
 * first statement, the comment is at the top of the file, and the real reading
 * of it covers every test of the file.
 */
function headMarkOnly(p: Program, spec: string, r: Plain): boolean {
  if (OFF.has('file mark')) return false;
  if (!('file' in r) || r.file.length === 0) return false;
  if (!r.file.every((x) => x === JSON.stringify({ kind: 'marked' })))
    return false;
  const mod = p.modules[spec];
  const head = mod?.items[0];
  return (
    mod !== undefined &&
    mod.always !== true &&
    head?.t === 'stmt' &&
    head.always === true
  );
}

export const PACKAGE_PLACE =
  'a package another package depends on stands where it is first imported';

/**
 * The real load program with every package where the model's stands: after
 * the packages it depends on, at its first load. The real tree does not read
 * what a package depends on, so it keeps a package where it is first
 * imported; the true place is the first of that and the load of a package
 * that depends on it, so the real program changes whenever the true one does.
 */
function packagesPlaced(s: Sides, roots: string[]): string {
  const out: string[] = [];
  const seen = new Set<string>();
  const put = (key: string) => {
    if (seen.has(key)) return;
    seen.add(key);
    const name = key.slice('pkg:'.length);
    const pkg = s.p.packages[name];
    if (pkg === undefined)
      return void out.push(JSON.stringify(['missing', key]));
    for (const dep of pkg.deps) put(`pkg:${dep}`);
    out.push(JSON.stringify(['package', key, packageKey(s.p, name)]));
  };
  for (const line of s.r.loadProgram(roots).text.split('\n')) {
    if (line === '') continue;
    const parts = JSON.parse(line) as string[];
    if (parts[0] === 'package' && parts[1]!.startsWith('pkg:')) put(parts[1]!);
    else out.push(line);
  }
  return out.join('\n');
}

/**
 * A whole-file real answer the model does not give whose every reason is the
 * load order or a package's line, where the load programs of the step that
 * made the record and of this one are the same once each package stands
 * where the model puts it.
 */
function packagePlaceOnly(
  was: Sides | undefined,
  now: Sides,
  spec: string,
  rec: RealRecord | undefined,
  r: Plain,
): boolean {
  if (was === undefined || rec === undefined || !('file' in r)) return false;
  if (r.file.length === 0) return false;
  for (const x of r.file) {
    if (!x.startsWith('{')) return false;
    const reason = JSON.parse(x) as FileReason;
    if (
      reason.kind !== 'load order' &&
      !(reason.kind === 'statement' && reason.module.startsWith('pkg:'))
    )
      return false;
  }
  const dyn = [...rec.dynRoots].sort().map((root) => [root]);
  return (
    packagesPlaced(was, [...was.p.setup, spec]) ===
      packagesPlaced(now, [...now.p.setup, spec]) &&
    dyn.every(
      (roots) => packagesPlaced(was, roots) === packagesPlaced(now, roots),
    )
  );
}

const stateOf = (r: ModelResult | Result | undefined) =>
  r === undefined ? 'runs' : 's' in r ? r.s : r.state;

/**
 * Sorts an unsound decision that rests on tests from no registration: one
 * that ran since its record started (the real record should hold its
 * callback), or one that never ran, where the question is whether any
 * reported result can differ.
 */
function looseCase(
  spec: string,
  m: Plain,
  r: Plain,
  was: ModelRecord | undefined,
  realOld: RealRecord | undefined,
  ran: Set<string> | undefined,
  run: ReturnType<typeof modelRun>,
):
  | { kind: 'loose ran' | 'loose never ran' | 'unsound'; what: string }
  | undefined {
  if ('file' in m || 'file' in r || !was) return undefined;
  const only = [
    ...new Set([
      ...[...m.reasons.keys()].filter((id) => !r.reasons.has(id)),
      ...[...m.stale].filter((id) => !r.stale.has(id)),
    ]),
  ];
  const loose = only.filter(
    (id) => was.tests[id] && was.tests[id].cb === undefined,
  );
  if (loose.length === 0) return undefined;
  const own = (id: string) =>
    !('file' in m) && (m.raw.get(id) ?? []).some((w) => !(w in MODEL_WORDS));
  const roots = loose.some(own) ? loose.filter(own) : loose;
  const hit = roots.filter((id) => ran?.has(id));
  if (hit.length > 0)
    return {
      kind: 'loose ran',
      what: `ran before: ${hit
        .map(
          (id) =>
            `${id} with real fns ${JSON.stringify(realOld?.tests[id]?.fns ?? null)}`,
        )
        .join('; ')}`,
    };
  const step = run.steps.find((x) => x.spec === spec);
  const reported = run.report.get(spec) ?? new Map<string, ModelResult>();
  const unbuilt =
    step !== undefined &&
    step.rounds.length > 0 &&
    step.rounds.every((x) => x.fileError === 'the build failed');
  const states = only.map((id) => {
    const now = step?.seen?.info.get(id);
    const model = stateOf(reported.get(id));
    const realSide = now?.skipped
      ? 'skip'
      : stateOf(realOld?.tests[id]?.result);
    const same =
      model === realSide ||
      realSide === 'runs' ||
      (unbuilt && model === 'runs');
    return { id, model, real: realSide, same, skipped: now?.skipped ?? null };
  });
  const what = `never ran: ${JSON.stringify(states)}`;
  return states.every((x) => x.same)
    ? { kind: 'loose never ran', what }
    : { kind: 'unsound', what };
}
