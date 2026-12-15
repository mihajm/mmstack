import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { Writable } from 'node:stream';
import {
  createVitest,
  experimental_getRunnerTask,
  type TestSpecification,
  type Vitest,
} from 'vitest/node';
import { passDecision } from './confirm';
import { decisionPath } from './decision';
import { disk } from './disk';
import { parse } from './parse';
import {
  record,
  sameResult,
  toConfirm,
  why as decided,
  type FsFact,
  type Result,
  type SpecRecord,
} from './record';
import { recording, type Recording } from './recording';
import { mockTargets } from './registration';
import { raisedOutsideTests, type StoredTask } from './report';
import { keyOf, resultsOf, Session, type ProjectState } from './run';
import { scope } from './scope';
import { Substitute } from './substitute';
import type { Tree } from './tree';
import type { Io } from './why';
import { fileLines, otherWords, unitShown, type DoctorSaid } from './words';

const says = (o: DoctorSaid) => otherWords(o);

/** Every sentence `alibi doctor` says, read from the table of words. */
export const DOCTOR_WORDS = {
  usage: says({ kind: 'doctor usage' }),
  missing: (path: string) => says({ kind: 'doctor missing', path }),
  notSpec: (path: string) => says({ kind: 'doctor not spec', path }),
  noRecord: (file: string) => says({ kind: 'doctor no record', file }),
  errored: (file: string) => says({ kind: 'doctor errored', file }),
  twoResults: (test: string, a?: Result, b?: Result) =>
    says({ kind: 'doctor two results', test, a, b }),
  twoRecords: (test: string, kinds: string[]) =>
    says({ kind: 'doctor two records', test, kinds }),
  twoSame: (file: string) => says({ kind: 'doctor two same', file }),
  erroredAgain: (file: string, run: string) =>
    says({ kind: 'doctor errored again', file, run }),
  alone: (tests: string, a?: Result, b?: Result) =>
    says({ kind: 'doctor alone', tests, a, b }),
  aloneSame: (file: string, parts: number) =>
    says({ kind: 'doctor alone same', file, parts }),
  shuffled: (test: string, seed: number, a?: Result, b?: Result) =>
    says({ kind: 'doctor shuffled', test, seed, a, b }),
  shuffledSame: (file: string, seed: number) =>
    says({ kind: 'doctor shuffled same', file, seed }),
  seedAgain: (file: string, seed: number) =>
    says({ kind: 'doctor seed again', file, seed }),
  reachable: (file: string, module: string) =>
    says({ kind: 'doctor reachable', file, module }),
  outside: (file: string, path: string) =>
    says({ kind: 'doctor outside', file, path }),
  whole: (file: string, why: string) =>
    says({ kind: 'doctor whole', file, why }),
  rebuilt: (file: string, tests: number, flaky: number, pinned: boolean) =>
    says({ kind: 'doctor rebuilt', file, tests, flaky, pinned }),
  cleared: (test: string) => says({ kind: 'doctor cleared', test }),
  wholeWhy: {
    settings: says({ kind: 'doctor whole settings' }),
    pinned: says({ kind: 'doctor whole pinned' }),
    shuffled: says({ kind: 'doctor whole shuffled' }),
    opaque: says({ kind: 'doctor whole opaque' }),
    hooksOverlap: says({ kind: 'doctor whole hooks overlap' }),
    unplaced: says({ kind: 'doctor whole unplaced' }),
    shared: says({ kind: 'doctor whole shared' }),
  },
};

const TEST_FACTS: [string, string][] = [
  ['fns', 'the functions it ran'],
  ['expands', 'the code it expanded'],
  ['fs', 'the files it read'],
  ['access', 'the bindings it read or wrote'],
  ['unnamed', 'a dynamic import alibi cannot name'],
  ['unseen', 'calls alibi cannot see into'],
  ['reflects', "a read of the runner's list of tests"],
  ['skipped', 'whether it was skipped'],
  ['timedOut', 'whether it timed out'],
  ['ended', 'how it ended'],
  ['cb', 'the registration it came from'],
];

const FILE_FACTS: [string, string][] = [
  ['order', 'the tests it collected'],
  ['fns', 'the functions the file ran outside its tests'],
  ['expands', 'the code the file expanded outside its tests'],
  ['fs', 'the files the file read outside its tests'],
  ['wrote', 'the files it wrote'],
  ['dynRoots', 'the modules it imported while it ran'],
  ['hooks', 'the bindings its hooks read or wrote'],
  ['anchors', 'where its suite hooks ran'],
  ['batches', 'the tests that ran concurrently'],
  ['overlaps', 'the tests whose runs overlapped'],
  ['stray', 'code that ran while no test was open'],
  ['hooksOverlap', 'hook phases that overlapped'],
  ['opaque', 'suites alibi could not tell apart'],
  ['lost', 'code alibi could not place'],
  ['unplaced', 'dynamic imports alibi could not place'],
  ['unnamed', 'a dynamic import alibi cannot name'],
  ['reflects', "a read of the runner's list of tests"],
  ['blind', 'whether its disk reads could be seen'],
  ['unseen', 'calls alibi cannot see into'],
];

/** One value as bytes that do not depend on key order or on the order of a list of plain values. */
function canon(v: unknown): string {
  if (Array.isArray(v)) {
    const items = v.map(canon);
    return `[${(v.every((x) => typeof x !== 'object') ? items.sort() : items).join(',')}]`;
  }
  if (v !== null && typeof v === 'object')
    return `{${Object.keys(v)
      .sort()
      .map(
        (k) =>
          `${JSON.stringify(k)}:${canon((v as Record<string, unknown>)[k])}`,
      )
      .join(',')}}`;
  return JSON.stringify(v ?? null);
}

/** What differs between two recordings of one thing, by kind of fact; the units of a list, where it is one. */
function differs(facts: [string, string][], a: object, b: object): string[] {
  const out: string[] = [];
  for (const [field, words] of facts) {
    const x = (a as Record<string, unknown>)[field];
    const y = (b as Record<string, unknown>)[field];
    if (canon(x) === canon(y)) continue;
    if (Array.isArray(x ?? []) && Array.isArray(y ?? [])) {
      const one = new Set((x ?? []) as unknown[]);
      const two = new Set((y ?? []) as unknown[]);
      const odd = [...one, ...two].filter(
        (u) => typeof u === 'string' && one.has(u) !== two.has(u),
      ) as string[];
      if (odd.length > 0) {
        const named = field === 'fns' || field === 'expands';
        out.push(
          `${words} (${odd.map((u) => (named ? unitShown(u) : u)).join(', ')})`,
        );
        continue;
      }
    }
    out.push(words);
  }
  return out;
}

class Sink extends Writable {
  override _write(_c: Buffer, _e: string, done: () => void) {
    done();
  }
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

const real = (path: string) => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

const isStored = (t: unknown): t is StoredTask =>
  typeof t === 'object' && t !== null && Array.isArray((t as StoredTask).tasks);

/** What a run of the file gave: its recording, the results of the tests that ran, an error outside them. */
type Got = { r?: Recording; res: Map<string, Result>; errored: boolean };

/** vitest's shuffle of the tests of a file, set to `seed`. */
const shuffling = (seed: number) => ({
  sequence: { shuffle: { files: false, tests: true }, seed },
});

/** `alibi doctor <spec file> [--seed <n>]`: examines the file from scratch and rebuilds its record. 0: nothing found. */
export async function doctor(
  argv: readonly string[],
  cwd: string,
  io: Io,
): Promise<number> {
  const at = argv.indexOf('--seed');
  const seeded = at < 0 ? undefined : Number(argv[at + 1]);
  const files = argv.filter((_, i) => at < 0 || (i !== at && i !== at + 1));
  const file = files[0];
  if (
    files.length !== 1 ||
    file === undefined ||
    file.startsWith('-') ||
    (seeded !== undefined && !Number.isSafeInteger(seeded))
  ) {
    io.err(DOCTOR_WORDS.usage);
    return 1;
  }
  const path = resolve(cwd, file);
  if (!existsSync(path)) {
    io.err(DOCTOR_WORDS.missing(file));
    return 1;
  }
  const exitCode = process.exitCode;
  const sink = new Sink();
  let v: Vitest;
  try {
    v = await createVitest(
      'test',
      { root: cwd, watch: false, run: true, reporters: [] } as never,
      {},
      { stdout: sink, stderr: sink },
    );
  } catch (e) {
    io.err(message(e));
    return 1;
  }
  try {
    const target = real(path);
    const runs = (await v.globTestSpecifications()).filter(
      (s) => real(s.moduleId) === target,
    );
    if (runs.length === 0) {
      io.err(otherWords({ kind: 'no config runs', file }));
      return 1;
    }
    const session = Session.existing(v);
    if (session === undefined) {
      io.err(otherWords({ kind: 'no plugin' }));
      return 1;
    }
    const specs = runs.filter(
      (s) => session.states.get(s.project.name)?.recorded === true,
    );
    if (specs.length === 0) {
      io.err(DOCTOR_WORDS.notSpec(file));
      return 1;
    }
    const seed = seeded ?? Date.now();
    let found = false;
    for (const spec of specs)
      if (await examine(v, session, spec, seed, cwd, io)) found = true;
    return found ? 1 : 0;
  } catch (e) {
    io.err(message(e));
    return 1;
  } finally {
    await v.close();
    process.exitCode = exitCode;
  }
}

/** A run of the file in a second instance: in full, or as the decision file in `folder` picks. */
async function again(
  s: Substitute,
  state: ProjectState,
  spec: TestSpecification,
  t: Tree,
  key: string,
  folder = '',
): Promise<Got> {
  const ran = await s.run(state.name, spec.moduleId, folder);
  const got = Session.of(ran.module.project.vitest).take(
    state.name,
    spec.moduleId,
  );
  const file = got?.arrival.recording;
  if (got === undefined || file === undefined)
    return { res: new Map(), errored: true };
  const r = recording(t, key, file, got.arrival.windows, got.arrival.text);
  return {
    r,
    res: resultsOf(r, [...ran.module.children.allTests()]),
    errored:
      ran.unhandled.length > 0 ||
      raisedOutsideTests(experimental_getRunnerTask(ran.module)),
  };
}

/** The modules the file loads that could reach vitest's mocker in a way the tool does not follow. */
function unfollowed(state: ProjectState, rec: SpecRecord): string[] {
  return rec.modules.filter((m) => {
    let text: string;
    try {
      text = readFileSync(join(state.root, m), 'utf8');
    } catch {
      return false;
    }
    const parsed = parse(m, text);
    if (parsed === undefined) return false;
    const got = mockTargets(parsed, scope(parsed));
    return got.reachable && !got.unreadable;
  });
}

/** Why the record makes the file run as a whole, in the words of each cause. */
function wholeWhy(
  state: ProjectState,
  t: Tree,
  key: string,
  rec: SpecRecord,
  fs: FsFact | undefined,
  pinnedBy: { alone: boolean; order: boolean },
) {
  const w = DOCTOR_WORDS.wholeWhy;
  const d = decided(t, key, rec, state.marks(t), state.wholeFile(key), fs);
  const out = 'file' in d ? fileLines(d) : [];
  if (state.wholeFile(key)) out.push(w.settings);
  if (!rec.wholeFile) return out;
  const unplaced = Object.entries(rec.anchors).some(
    ([suite, cbs]) => suite !== '' && cbs.length === 0,
  );
  if (rec.pinned && (pinnedBy.alone || !pinnedBy.order)) out.push(w.pinned);
  if (rec.pinned && pinnedBy.order) out.push(w.shuffled);
  if (rec.opaque) out.push(w.opaque);
  if (rec.hooksOverlap) out.push(w.hooksOverlap);
  if (unplaced) out.push(w.unplaced);
  if (!rec.pinned && !rec.opaque && !rec.hooksOverlap && !unplaced)
    out.push(w.shared);
  return out;
}

/** The tests marked flaky before that are in the rebuilt record, unmarked, and gave one result in every run. */
export const cleared = (
  marked: readonly string[],
  rec: SpecRecord,
  unsteady: ReadonlySet<string>,
): string[] =>
  marked.filter(
    (id) =>
      rec.order.includes(id) && !rec.flaky.includes(id) && !unsteady.has(id),
  );

/** The three examinations of one spec file of one project, the lines about it, its record rebuilt. `true`: something was found. */
async function examine(
  v: Vitest,
  session: Session,
  spec: TestSpecification,
  seed: number,
  cwd: string,
  io: Io,
): Promise<boolean> {
  const state = session.states.get(spec.project.name)!;
  const name = state.name;
  const key = keyOf(state.root, spec.moduleId);
  const file = `${name === '' ? '' : `|${name}| `}${relative(cwd, spec.moduleId)}`;
  if (state.shares()) {
    io.out(`${file}: ${otherWords({ kind: 'shared worker' })}`);
    return true;
  }
  const store = session.store;
  const marked = store.entry(name, key)?.record.flaky ?? [];
  store.removeEntry(name, key);
  const first = await v.runTestSpecifications([spec], false);
  const module = spec.testModule;
  const arrival = state.arrivals.findLast((a) => a.moduleId === spec.moduleId);
  const entry = store.entry(name, key);
  if (
    first.unhandledErrors.length > 0 ||
    module === undefined ||
    arrival?.recording === undefined ||
    raisedOutsideTests(experimental_getRunnerTask(module)) ||
    entry?.record.uncacheable === true
  ) {
    io.out(DOCTOR_WORDS.errored(file));
    return true;
  }
  if (entry === undefined) throw new Error(DOCTOR_WORDS.noRecord(file));
  const t = state.tree();
  const r1 = recording(
    t,
    key,
    arrival.recording,
    arrival.windows,
    arrival.text,
  );
  const res1 = resultsOf(r1, [...module.children.allTests()]);
  const own = (x: Vitest) => Session.of(x).ownReporters();
  const sub = new Substitute(v, session, own);
  const mixed = new Substitute(v, session, own, shuffling(seed));
  const said: string[] = [];
  const named = (id: string) => `${file} > ${id}`;
  try {
    const second = await again(sub, state, spec, t, key);
    const flaky: string[] = [];
    let quiet = true;
    if (second.errored)
      said.push(DOCTOR_WORDS.erroredAgain(file, 'second full run'));
    for (const id of r1.order) {
      const a = res1.get(id);
      const b = second.res.get(id);
      if ((a !== undefined || b !== undefined) && !sameResult(a, b)) {
        flaky.push(id);
        said.push(DOCTOR_WORDS.twoResults(named(id), a, b));
        continue;
      }
      const kinds = differs(
        TEST_FACTS,
        r1.tests[id] ?? {},
        second.r?.tests[id] ?? {},
      );
      if (kinds.length > 0)
        said.push(DOCTOR_WORDS.twoRecords(named(id), kinds));
    }
    const fileKinds = differs(FILE_FACTS, r1, second.r ?? {});
    if (fileKinds.length > 0)
      said.push(DOCTOR_WORDS.twoRecords(file, fileKinds));
    if (said.length === 0) said.push(DOCTOR_WORDS.twoSame(file));
    else quiet = false;
    const failures = state.settings.cacheFailures;
    const root = session.readsRoot();
    const facts = arrival.facts;
    const now = root === undefined ? undefined : disk(root);
    const fs =
      now === undefined
        ? undefined
        : (k: string) => facts?.get(k) ?? now.fact(k);
    const marks = state.marks(t);
    const at = Math.max(0, ...Object.values(entry.record.verified));
    const make = (pinned: boolean, repeated: string[] = []) =>
      record(
        t,
        key,
        r1,
        res1,
        { ...entry.record, pinned, flaky },
        at,
        { run: 'full', pin: pinned },
        marks,
        state.wholeFile(key),
        fs,
        root && keyOf(root, spec.moduleId),
        { confirmed: { repeated, flipped: [] }, cacheFailures: failures },
      );
    const ask = toConfirm(t, key, r1, res1, make(false), marks, failures);
    const repeated = (ask?.failed ?? []).filter(
      (id) => !second.errored && sameResult(res1.get(id), second.res.get(id)),
    );
    let rec = make(false, repeated);
    const grouped = new Set(rec.groups.flat());
    const parts = [
      ...rec.groups,
      ...rec.order.filter((id) => !grouped.has(id)).map((id) => [id]),
    ];
    const folder = store.openRun();
    const unsteady = new Set<string>();
    let pinned = false;
    try {
      for (const part of parts) {
        store.writeDecision(
          decisionPath(folder, name, spec.moduleId),
          passDecision(
            t,
            key,
            arrival.text,
            r1,
            isStored(entry.tree) ? entry.tree : undefined,
            part,
          ),
        );
        const alone = await again(sub, state, spec, t, key, folder);
        const offs = part.filter(
          (id) =>
            !flaky.includes(id) && !sameResult(alone.res.get(id), res1.get(id)),
        );
        for (const id of offs) unsteady.add(id);
        const off = offs[0];
        if (!alone.errored && off === undefined) continue;
        pinned = true;
        if (alone.errored)
          said.push(
            DOCTOR_WORDS.erroredAgain(file, `run of ${part.join(', ')} alone`),
          );
        said.push(
          DOCTOR_WORDS.alone(
            named(part.join(', ')),
            res1.get(off ?? part[0]!),
            alone.res.get(off ?? part[0]!),
          ),
        );
        break;
      }
    } finally {
      store.closeRun(folder);
    }
    if (!pinned) said.push(DOCTOR_WORDS.aloneSame(file, parts.length));
    const mixedGot = await again(mixed, state, spec, t, key);
    const moved = r1.order.filter(
      (id) =>
        !flaky.includes(id) && !sameResult(res1.get(id), mixedGot.res.get(id)),
    );
    if (mixedGot.errored)
      said.push(DOCTOR_WORDS.erroredAgain(file, 'shuffled run'));
    for (const id of moved)
      said.push(
        DOCTOR_WORDS.shuffled(
          named(id),
          seed,
          res1.get(id),
          mixedGot.res.get(id),
        ),
      );
    if (moved.length > 0 || mixedGot.errored)
      said.push(DOCTOR_WORDS.seedAgain(relative(cwd, spec.moduleId), seed));
    else said.push(DOCTOR_WORDS.shuffledSame(file, seed));
    if (pinned || moved.length > 0) rec = make(true, repeated);
    const reach = unfollowed(state, rec);
    for (const m of reach) said.push(DOCTOR_WORDS.reachable(file, m));
    const outside = arrival.recording.outside ?? [];
    for (const p of outside) said.push(DOCTOR_WORDS.outside(file, p));
    for (const why of wholeWhy(state, t, key, rec, fs, {
      alone: pinned,
      order: moved.length > 0,
    }))
      said.push(DOCTOR_WORDS.whole(file, why));
    for (const id of cleared(marked, rec, new Set([...unsteady, ...moved])))
      said.push(DOCTOR_WORDS.cleared(named(id)));
    store.writeEntry(name, key, { ...entry, record: rec });
    said.push(
      DOCTOR_WORDS.rebuilt(
        file,
        rec.order.length,
        rec.flaky.length,
        rec.pinned,
      ),
    );
    return (
      !quiet ||
      pinned ||
      moved.length > 0 ||
      mixedGot.errored ||
      reach.length > 0 ||
      outside.length > 0
    );
  } finally {
    for (const line of said) io.out(line);
    await sub.close();
    await mixed.close();
  }
}
