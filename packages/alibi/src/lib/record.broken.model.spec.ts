import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { alibi } from './plugin';
import { recording } from './recording';
import {
  ALL,
  SCRATCH,
  copyPackage,
  freshDir,
  functionsOf,
  orphans,
  readText,
  runOnce,
  sample,
  sourceFiles,
  writeText,
  type BreakableFn,
  type Outcome,
  type RunSpec,
} from './record.support';
import type { Tree } from './tree';

const SAMPLE = 40;
const SEED = 20261127;
const LOG = join(SCRATCH, 'broken.jsonl');
const SPOIL = process.env['ALIBI_RECORD_SPOIL'];

vi.setConfig({ testTimeout: ALL ? 7_200_000 : 900_000 });

type Recorded = {
  /** Outcome key of a test to the units in its own record. */
  own: Map<string, Set<string>>;
  /** Spec file to the units in its file's record. */
  file: Map<string, Set<string>>;
  tree: Tree;
  outcome: Outcome;
};

async function record(
  base: Omit<RunSpec, 'plugins' | 'cacheDir'>,
): Promise<Recorded> {
  const plugin = alibi();
  const run = await runOnce({
    ...base,
    plugins: [plugin],
    cacheDir: join(SCRATCH, 'cache', 'broken-marked'),
  });
  const tree = plugin.tree();
  if (!tree) throw new Error('the plugin built no tree');
  const own = new Map<string, Set<string>>();
  const file = new Map<string, Set<string>>();
  for (const a of plugin.arrivals) {
    if (!a.recording) continue;
    const r = recording(tree, a.key, a.recording, a.windows, a.text);
    file.set(a.key, new Set(r.fns));
    for (const t of Object.values(r.tests)) {
      const key = run.outcome.ids.get(t.task);
      if (key !== undefined)
        own.set(key, new Set([...t.fns, ...(t.cb ? [t.cb] : [])]));
    }
  }
  return { own, file, tree, outcome: run.outcome };
}

/** The units the tree gives a function: a marker key of its file whose offset falls in the function's head. */
function unitsOf(tree: Tree, fn: BreakableFn): string[] {
  const out: string[] = [];
  for (const [key, unit] of tree.fnUnit) {
    const cut = key.lastIndexOf(':');
    if (key.slice(0, cut) !== fn.file) continue;
    const at = Number(key.slice(cut + 1));
    if (at >= fn.from && at <= fn.to) out.push(unit);
  }
  return out;
}

const PROCESS_EVENT =
  /\.on\(\s*['"`](unhandledRejection|uncaughtException|rejectionHandled|warning)['"`]/;

/**
 * A change that comes through a process-wide event, proved four ways: the
 * changed test's own record lacks the broken unit; the unit ran in another test of the same file (its own record holds
 * it); the changed test's new result carries the broken function's error;
 * and the changed test ran a function of its spec file that subscribes to a
 * process-wide event. Undefined when any part fails.
 */
function throughTheProcess(
  rec: Recorded,
  root: string,
  units: string[],
  key: string,
  was: string,
  now: string | undefined,
): string | undefined {
  const spec = specOf(key);
  const others = [...rec.own]
    .filter(
      ([k, set]) =>
        k !== key && specOf(k) === spec && units.some((u) => set.has(u)),
    )
    .map(([k]) => k);
  if (others.length === 0) return undefined;
  if (now === undefined || !/\bbroken\b/.test(now) || /\bbroken\b/.test(was))
    return undefined;
  const own = rec.own.get(key) ?? new Set<string>();
  if (units.some((u) => own.has(u))) return undefined;
  const listener = functionsOf(spec, readText(join(root, spec))).find(
    (f) =>
      PROCESS_EVENT.test(f.source) &&
      unitsOf(rec.tree, f).some((u) => own.has(u)),
  );
  if (!listener) return undefined;
  return `ran in ${others.length} other tests (${others[0]}); the new result carries the error (${now.slice(0, 120)}); the test ran ${listener.name} (${spec}:${listener.line}), which listens to ${PROCESS_EVENT.exec(listener.source)![1]}`;
}

const specOf = (testKey: string) => testKey.slice(0, testKey.indexOf(' > '));

type Tally = {
  /** Changes counted as state shared through the process, which the tool assumes is absent, each with its proof. */
  process: string[];
  functions: number;
  noUnit: string[];
  changed: number;
  findings: string[];
  price: number;
  runs: number;
};

async function check(pkg: string): Promise<Tally> {
  const root = copyPackage(pkg, freshDir('broken'));
  const base = {
    root,
    include: ['src/**/*.spec.ts'],
    passWithNoTests: true,
    limitMs: 300_000,
  };
  const rec = await record(base);
  const plain = await runOnce({
    ...base,
    plugins: [],
    cacheDir: join(SCRATCH, 'cache', 'broken-plain'),
  });
  const unlike = [...plain.outcome.tests]
    .filter(([k, v]) => rec.outcome.tests.get(k) !== v)
    .map(([k]) => k);
  const all = sourceFiles(root).flatMap((f) =>
    functionsOf(f, readText(join(root, f))),
  );
  const chosen = ALL ? all : sample(all, SAMPLE, SEED);
  const tally: Tally = {
    process: [],
    functions: chosen.length,
    noUnit: [],
    changed: 0,
    findings: [],
    price: 0,
    runs: 0,
  };
  for (const fn of chosen) {
    const where = `${fn.file}:${fn.line} ${fn.name}`;
    const units = unitsOf(rec.tree, fn);
    if (units.length === 0) tally.noUnit.push(where);
    const path = join(root, fn.file);
    const original = readText(path);
    writeText(path, fn.broken);
    let broken: Outcome;
    try {
      broken = (
        await runOnce({
          ...base,
          plugins: [],
          cacheDir: join(SCRATCH, 'cache', 'broken-plain'),
        })
      ).outcome;
    } finally {
      writeText(path, original);
    }
    tally.runs++;
    const holds = (set: Set<string> | undefined) =>
      units.some((u) => set?.has(u) === true && !(SPOIL === 'unit'));
    for (const [key, was] of plain.outcome.tests) {
      if (unlike.includes(key)) continue;
      const spec = specOf(key);
      const loadFailed =
        broken.modules.get(spec) !== plain.outcome.modules.get(spec) &&
        broken.modules.get(spec) !== '[]';
      const now = broken.tests.get(key);
      const changed = now !== was;
      const inOwn = holds(rec.own.get(key));
      const inFile = holds(rec.file.get(spec));
      if (changed) {
        tally.changed++;
        const ok = loadFailed ? inFile : inOwn || inFile;
        const why =
          ok || loadFailed
            ? undefined
            : throughTheProcess(rec, root, units, key, was, now);
        if (why !== undefined)
          tally.process.push(
            `${where} [${units.join(' ')}] changed ${key}: ${why}`,
          );
        else if (!ok)
          tally.findings.push(
            `${where} [${units.join(' ') || 'no unit'}] changed ${key}${loadFailed ? ' (its file failed to load)' : ''}: ${was} -> ${now ?? 'absent'}; own record ${JSON.stringify([...(rec.own.get(key) ?? [])].filter((u) => u.startsWith(`fn:${fn.file}`)))}`,
          );
      } else if (inOwn || inFile) tally.price++;
    }
  }
  appendFileSync(
    LOG,
    `${JSON.stringify({ at: new Date().toISOString(), pkg, all: all.length, spoil: SPOIL ?? null, ...tally, findings: tally.findings.slice(0, 50), findingCount: tally.findings.length, throughTheProcess: tally.process, recordedTests: rec.own.size, recordedRunDiffers: unlike.length, recordedRunDiffersSome: unlike.slice(0, 5).map((k) => `${k}: plain ${plain.outcome.tests.get(k)} | marked ${rec.outcome.tests.get(k)}`.slice(0, 300)), plainTests: plain.outcome.tests.size, orphans: orphans().map((l) => l.trim().split(/\s+/)[0]) })}\n`,
  );
  return tally;
}

describe('a broken function is in the record of every test it breaks', () => {
  for (const pkg of ['packages/translate-tools', 'packages/mesh/protocol'])
    it(`${pkg}: ${ALL ? 'every function' : `${SAMPLE} functions, seed ${SEED}`}`, async () => {
      const t = await check(pkg);
      expect(t.runs).toBeGreaterThan(0);
      expect(t.changed, 'no broken function changed any test').toBeGreaterThan(
        0,
      );
      expect(
        t.findings.slice(0, 10),
        `${t.findings.length} tests changed with the unit in neither record`,
      ).toEqual([]);
    });
});
