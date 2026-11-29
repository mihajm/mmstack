import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { knownGlobals, type Options } from './forms';
import { parse, type Parsed } from './parse';
import { scope } from './scope';
import { summarize, type FileSummary } from './summary';
import { SOURCE_FACTS, tree, type Project, type Target } from './tree';
import { hash } from './written';

const ON = process.env['ALIBI_TIMING'] === '1';
const REPEAT = Number(process.env['ALIBI_TIMING_REPEAT'] ?? 10);
const ROOT = join(import.meta.dirname, '../../../..');
const STORE = process.env['ALIBI_TIMING_STORE'] ?? '/tmp/alibi-t1c-check/store';
const OUT =
  process.env['ALIBI_TIMING_OUT'] ?? '/tmp/alibi-t1c-check/timing.json';
const PROJECTS = [
  'packages/mesh/protocol',
  'packages/translate-tools',
  'packages',
];
const SKIP = new Set([
  'node_modules',
  'dist',
  '.nx',
  'coverage',
  '.angular',
  'tmp',
]);
const OPTIONS: Options = { known: knownGlobals(true), runnerGlobals: true };

vi.setConfig({ testTimeout: 3_600_000 });

function sources(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) sources(p, out);
    else if (/\.tsx?$/.test(e.name) && !e.name.endsWith('.d.ts')) out.push(p);
  }
  return out;
}

const aliases = Object.entries(
  (
    JSON.parse(readFileSync(join(ROOT, 'tsconfig.base.json'), 'utf8')) as {
      compilerOptions: { paths: Record<string, string[]> };
    }
  ).compilerOptions.paths,
);

function resolver(known: ReadonlySet<string>) {
  const asFile = (base: string) =>
    [
      base,
      `${base}.ts`,
      `${base}.tsx`,
      base.replace(/\.js$/, '.ts'),
      `${base}/index.ts`,
    ].find((c) => known.has(c));
  return (from: string, spec: string): Target => {
    if (spec.startsWith('.')) {
      const f = asFile(relative(ROOT, join(ROOT, dirname(from), spec)));
      return f ? { k: 'file', path: f } : { k: 'missing' };
    }
    const hit = aliases.find(([a]) => a === spec)?.[1][0];
    const f = hit ? asFile(hit.replace(/^\.\//, '')) : undefined;
    return f
      ? { k: 'file', path: f }
      : { k: 'package', name: spec, key: spec, inlined: false };
  };
}

type Times = Record<string, number>;
type Phase1 = (
  path: string,
  text: string,
  key: string,
  t: Times,
) => FileSummary | 'does not parse';

const clock = (t: Times, k: string, start: number) => {
  t[k] = (t[k] ?? 0) + performance.now() - start;
};

/** Phase 1 for a file not in the store: parse, scope (on its own, to time it), summarize, and store. */
const fresh =
  (store: string | undefined): Phase1 =>
  (path, text, key, t) => {
    let s = performance.now();
    const parsed: Parsed | undefined = parse(path, text);
    clock(t, 'parse', s);
    if (!parsed) return 'does not parse';
    s = performance.now();
    scope(parsed);
    clock(t, 'scope', s);
    s = performance.now();
    const summary = summarize(parsed, OPTIONS);
    clock(t, 'summarize', s);
    if (store !== undefined)
      writeFileSync(join(store, `${key}.json`), JSON.stringify(summary));
    return summary;
  };

/** One run: the import closure of the project's spec files, phase 1 for each file, then the tree, every load program and `all()`. */
const loaded = new Map<string, string[]>();

function run(
  dir: string,
  phase1: (path: string) => Phase1,
  change?: string,
): Times {
  const t: Times = {};
  const start = performance.now();
  const known = new Set(sources(dir));
  const specs = [...known].filter((p) => /\.spec\.tsx?$/.test(p));
  const resolve = resolver(new Set(sources('packages').concat(sources(dir))));
  const files: Project['files'] = new Map();
  const map: Project['resolve'] = new Map();
  const todo = [...specs];
  while (todo.length) {
    const path = todo.pop()!;
    if (files.has(path)) continue;
    let s = performance.now();
    let text = readFileSync(join(ROOT, path), 'utf8');
    if (path === change) text = `${text}\nexport const __changed = 1;\n`;
    clock(t, 'read', s);
    s = performance.now();
    const key = hash(text);
    clock(t, 'hash', s);
    const summary = phase1(path)(path, text, key, t);
    files.set(path, summary);
    if (summary === 'does not parse') continue;
    for (const spec of new Set([...summary.loads, ...dyn(summary)])) {
      const target = resolve(path, spec);
      map.set(`${path}\n${spec}`, target);
      if (target.k === 'file') todo.push(target.path);
    }
  }
  const s = performance.now();
  const r = tree({
    files,
    resolve: map,
    specs,
    setup: [],
    facts: SOURCE_FACTS,
  });
  for (const spec of specs) r.loadProgram([spec]);
  r.all();
  clock(t, 'phase 2', s);
  t['total'] = performance.now() - start;
  loaded.set(dir, [...files.keys()]);
  t['files'] = files.size;
  t['specs'] = specs.length;
  return t;
}

const dyn = (s: FileSummary): string[] => {
  const out: string[] = [];
  JSON.stringify(s, (_k, v: unknown) => {
    const r = v as { k?: unknown; from?: unknown } | null;
    if (typeof r === 'object' && r !== null && r.k === 'dyn')
      out.push(String(r.from));
    return v;
  });
  return out;
};

const stats = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return {
    median: Math.round(s[Math.floor(s.length / 2)]! * 10) / 10,
    worst: Math.round(s[s.length - 1]! * 10) / 10,
  };
};

describe.runIf(ON)('the timing check', () => {
  it('cold, one file changed, nothing changed', () => {
    const report: Record<string, unknown> = {};
    for (const dir of PROJECTS) {
      const store = join(STORE, dir.replace(/\//g, '_'));
      mkdirSync(store, { recursive: true });
      const fromStore =
        (path: string, changed: string | undefined): Phase1 =>
        (p, text, key, t) => {
          if (path === changed) return fresh(store)(p, text, key, t);
          const s = performance.now();
          const summary = JSON.parse(
            readFileSync(join(store, `${key}.json`), 'utf8'),
          ) as FileSummary;
          clock(t, 'store', s);
          return summary;
        };
      const cold: Times[] = [];
      for (let n = 0; n < REPEAT; n++) cold.push(run(dir, () => fresh(store)));
      const changed = (loaded.get(dir) ?? [])
        .filter((p) => !/\.spec\.tsx?$/.test(p))
        .sort()[0];
      const one: Times[] = [];
      for (let n = 0; n < REPEAT; n++)
        one.push(run(dir, (p) => fromStore(p, changed), changed));
      const none: Times[] = [];
      for (let n = 0; n < REPEAT; n++)
        none.push(run(dir, (p) => fromStore(p, undefined)));
      const parts = (ts: Times[]) =>
        Object.fromEntries(
          [...new Set(ts.flatMap((x) => Object.keys(x)))].map((k) => [
            k,
            stats(ts.map((x) => x[k] ?? 0)),
          ]),
        );
      report[dir] = {
        changed,
        cold: parts(cold),
        one: parts(one),
        none: parts(none),
      };
    }
    writeFileSync(OUT, JSON.stringify(report, null, 1));
    console.log(JSON.stringify(report));
    expect(Object.keys(report)).toHaveLength(PROJECTS.length);
  });
});

it.skipIf(ON)('the timing check runs only with ALIBI_TIMING=1', () => {
  expect(ON).toBe(false);
});
