import {
  appendFileSync,
  cpSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import {
  SCRATCH,
  copyPackage,
  differ,
  filesUnder,
  fresh,
  go,
  namedBy,
  view,
  workspace,
  type Go,
  type Out,
} from './packages.support';
import { Store, storeDir } from './store';
import type { Tree } from './tree';

const ALL = process.env['ALIBI_PACKAGES_ALL'] !== undefined;
const SAMPLE = Number(process.env['ALIBI_PACKAGES_SAMPLE'] ?? 12);
const LOG = join(SCRATCH, 'reads.results.txt');
const note = (line: string) => appendFileSync(LOG, `${line}\n`);
const OUT = join(SCRATCH, 'out');

/** A spec file whose every test reads the disk one way, and files a snapshot reads. */
function handMade(): { dir: string; ws: string; o: Go } {
  mkdirSync(OUT, { recursive: true });
  const dir = workspace(
    'reads',
    {
      'data/top.txt': 't',
      'data/a.txt': 'a',
      'data/b.txt': 'b',
      'data/h.txt': 'h',
      'data/s.txt': 's',
      'data/fd.txt': 'fd',
      'data/list/one.txt': '1',
      'data/tree/x/y.txt': 'y',
      'data/od/o.txt': 'o',
      'data/glob/g.txt': 'g',
      'data/acc.txt': 'acc',
      'data/size.txt': 'four',
      'data/kind/k.txt': 'k',
      'data/req.json': '{ "v": 1 }\n',
      'data/copy.txt': 'c',
      'data/child.txt': 'k',
      'data/w.txt': 'w',
      'r.spec.ts': [
        "import { accessSync, closeSync, copyFileSync, createReadStream, existsSync, globSync, lstatSync, opendirSync, openSync, promises, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, statSync } from 'node:fs';",
        "import { spawnSync } from 'node:child_process';",
        "import { Worker } from 'node:worker_threads';",
        "import { createRequire } from 'node:module';",
        "import { join } from 'node:path';",
        "import { expect, it } from 'vitest';",
        'const at = (p: string) => `${import.meta.dirname}/data/${p}`;',
        `const OUT = ${JSON.stringify(OUT)};`,
        "const top = readFileSync(at('top.txt'), 'utf8');",
        "it('sync', () => { expect(readFileSync(at('a.txt'), 'utf8')).toBe('a'); });",
        "it('promise', async () => { expect(await promises.readFile(at('b.txt'), 'utf8')).toBe('b'); });",
        "it('handle', async () => { const h = await promises.open(at('h.txt')); try { expect(await h.readFile('utf8')).toBe('h'); } finally { await h.close(); } });",
        "it('stream', async () => { let s = ''; for await (const c of createReadStream(at('s.txt'), 'utf8')) s += c; expect(s).toBe('s'); });",
        "it('fd', () => { const fd = openSync(at('fd.txt'), 'r'); const b = Buffer.alloc(16); const n = readSync(fd, b); closeSync(fd); expect(b.subarray(0, n).toString()).toBe('fd'); });",
        "it('list', () => { expect(readdirSync(at('list'))).toEqual(['one.txt']); });",
        "it('recursive', () => { expect(readdirSync(at('tree'), { recursive: true }).map(String).sort()).toEqual(['x', 'x/y.txt']); });",
        "it('opendir', () => { const d = opendirSync(at('od')); const names: string[] = []; let e; while ((e = d.readSync())) names.push(e.name); d.closeSync(); expect(names).toEqual(['o.txt']); });",
        "it('glob', () => { expect(globSync('*.txt', { cwd: at('glob') })).toEqual(['g.txt']); });",
        "it('exists', () => { expect(existsSync(at('maybe.txt'))).toBe(false); });",
        "it('access', () => { let ok = true; try { accessSync(at('acc.txt')); } catch { ok = false; } expect(ok).toBe(true); });",
        "it('stat size', () => { expect(statSync(at('size.txt')).size).toBe(4); });",
        "it('lstat kind', () => { expect(lstatSync(at('kind')).isDirectory()).toBe(true); });",
        "it('readlink', () => { expect(readlinkSync(at('link'))).toBe('a.txt'); });",
        "it('realpath', () => { expect(realpathSync(at('link')).endsWith('/a.txt')).toBe(true); });",
        "it('copy', () => { const to = join(OUT, `copy-${process.pid}-${Math.random()}`); copyFileSync(at('copy.txt'), to); expect(readFileSync(to, 'utf8')).toBe('c'); });",
        "it('require json', () => { expect(createRequire(import.meta.url)('./data/req.json').v).toBe(1); });",
        "it('child', () => { const r = spawnSync(process.execPath, ['-e', `process.stdout.write(require('fs').readFileSync(${JSON.stringify(at('child.txt'))}, 'utf8'))`]); expect(String(r.stdout)).toBe('k'); });",
        "it('worker', async () => { const w = new Worker(`require('worker_threads').parentPort.postMessage(require('fs').readFileSync(${JSON.stringify(at('w.txt'))}, 'utf8'))`, { eval: true }); const m = await new Promise((r) => w.once('message', r)); await w.terminate(); expect(m).toBe('w'); });",
        "it('top', () => { expect(top).toBe('t'); });",
        "it('none', () => { expect(1).toBe(1); });",
        '',
      ].join('\n'),
      's.spec.ts':
        "import { expect, it } from 'vitest';\nit('snap', () => { expect('value').toMatchSnapshot(); });\nit('beside', () => { expect(1).toBe(1); });\n",
      'f.spec.ts':
        "import { expect, it } from 'vitest';\nit('fsnap', async () => { await expect('file value').toMatchFileSnapshot('./snaps/one.txt'); });\nit('other', () => { expect(1).toBe(1); });\n",
    },
    'proj',
  );
  symlinkSync('a.txt', join(dir, 'data/link'));
  return { dir, ws: dirname(dir), o: {} };
}

/** Child processes and workers are outside the claim: a change they alone see is reported, not counted. */
const OUTSIDE = new Set(['r.spec.ts > child', 'r.spec.ts > worker']);

/** Inputs of the environment key: a change to one runs everything, whatever the records say. */
const CONFIG =
  /(^|\/)(package\.json|tsconfig[^/]*\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|(vite|vitest)\.config\.[cm]?[jt]s|\.env[^/]*)$/;

type Fact = { kind: string; path: string };
type Readers = { tests: Map<string, Fact[]>; files: Map<string, Fact[]> };

/** Every fact of every stored record, by test (`spec > path`) and by spec file; tests a record does not reuse. */
function facts(dir: string, t: Tree) {
  const store = new Store(storeDir(dir));
  const r: Readers = { tests: new Map(), files: new Map() };
  const loose = new Set<string>();
  const parse = (k: string): Fact => {
    const at = k.indexOf(':');
    return { kind: k.slice(0, at), path: k.slice(at + 1) };
  };
  for (const spec of t.p.specs) {
    const e = store.entry('', spec);
    if (!e || e.record.uncacheable) {
      loose.add(spec);
      continue;
    }
    r.files.set(spec, (e.record.fs ?? []).map(parse));
    for (const [id, x] of Object.entries(e.record.tests)) {
      const key = `${spec} > ${id}`;
      if (!x.result) loose.add(key);
      r.tests.set(key, [
        ...(r.tests.get(key) ?? []),
        ...(x.fs ?? []).map(parse),
      ]);
    }
  }
  return { r, loose };
}

type Op = { what: string; path: string; apply: () => void; undo: () => void };

/** The ways one recorded path is changed: a byte added, removed or created, a file added to a folder. */
function ops(ws: string, path: string): Op[] {
  const abs = join(ws, path);
  const out: Op[] = [];
  let st: ReturnType<typeof lstatSync> | undefined;
  try {
    st = lstatSync(abs);
  } catch {
    st = undefined;
  }
  const aside = `${abs}.alibi-aside`;
  if (st === undefined)
    out.push({
      what: 'created',
      path,
      apply: () => {
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, 'created');
      },
      undo: () => rmSync(abs, { recursive: true, force: true }),
    });
  else if (st.isSymbolicLink()) {
    const was = readlinkSync(abs);
    const other = readdirSync(dirname(abs)).find(
      (n) =>
        n !== was &&
        n !== basename(abs) &&
        lstatSync(join(dirname(abs), n)).isFile(),
    );
    if (other !== undefined)
      out.push({
        what: 'retargeted',
        path,
        apply: () => {
          rmSync(abs);
          symlinkSync(other, abs);
        },
        undo: () => {
          rmSync(abs, { force: true });
          symlinkSync(was, abs);
        },
      });
    out.push({
      what: 'removed',
      path,
      apply: () => rmSync(abs),
      undo: () => {
        rmSync(abs, { recursive: true, force: true });
        symlinkSync(was, abs);
      },
    });
  } else if (st.isFile()) {
    const bytes = readFileSync(abs);
    out.push({
      what: 'a byte added',
      path,
      apply: () => writeFileSync(abs, Buffer.concat([bytes, Buffer.from('!')])),
      undo: () => writeFileSync(abs, bytes),
    });
    out.push({
      what: 'removed',
      path,
      apply: () => renameSync(abs, aside),
      undo: () => {
        rmSync(abs, { recursive: true, force: true });
        renameSync(aside, abs);
      },
    });
  } else if (st.isDirectory()) {
    const sub = readdirSync(abs).find((n) =>
      lstatSync(join(abs, n)).isDirectory(),
    );
    if (sub !== undefined)
      out.push({
        what: 'a file added below',
        path: `${path}/${sub}`,
        apply: () => writeFileSync(join(abs, sub, 'alibi-added.txt'), 'added'),
        undo: () => rmSync(join(abs, sub, 'alibi-added.txt'), { force: true }),
      });
    out.push({
      what: 'a file added',
      path,
      apply: () => writeFileSync(join(abs, 'alibi-added.txt'), 'added'),
      undo: () => rmSync(join(abs, 'alibi-added.txt'), { force: true }),
    });
    out.push({
      what: 'removed',
      path,
      apply: () => renameSync(abs, aside),
      undo: () => {
        rmSync(abs, { recursive: true, force: true });
        renameSync(aside, abs);
      },
    });
  }
  return out;
}

const under = (a: string, b: string) => a === b || a.startsWith(`${b}/`);

const parentOf = (path: string) =>
  path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '.';

/** The kinds of fact that cover a whole subtree: its paths, or its paths and each file's bytes. */
const DEEP = new Set(['subtree', 'contents']);

/**
 * Whether a fact can see this change, by what each kind's fact holds and no
 * wider. `target` is where the fact's path leads before the change (links
 * followed): a fact of a link sees what is done to the place it leads.
 * - a byte added to a file: `content` and `stat` of it (or of a link that
 *   leads to it), `contents` of a folder above it. Not `presence`, `listing`,
 *   `subtree`, `link`, `real`.
 * - a file added to a folder: any fact of the new path; `listing` and `stat`
 *   of that folder; `subtree` and `contents` of it or a folder above it.
 * - removed or created: any fact of the path or below it (or of a link that
 *   leads there); `listing` and `stat` of its folder; `subtree` and
 *   `contents` of a folder above it.
 * - a link retargeted: `link`, `real`, `content` and `stat` of the link;
 *   `stat` of its folder (the link is made again). Not `presence` (a link to
 *   a file either way), `listing`, `subtree`, `contents`.
 */
function sees(f: Fact, op: Op, target: (path: string) => string): boolean {
  const own = f.path === op.path || target(f.path) === op.path;
  const above = (kinds: (k: string) => boolean, of: string) =>
    (kinds(f.kind) && f.path === parentOf(of)) ||
    (DEEP.has(f.kind) && under(of, f.path) && f.path !== of);
  switch (op.what) {
    case 'a byte added':
      return (
        ((f.kind === 'content' || f.kind === 'stat') && own) ||
        (f.kind === 'contents' && under(op.path, f.path) && f.path !== op.path)
      );
    case 'retargeted':
      return (
        (['link', 'real', 'content', 'stat'].includes(f.kind) &&
          f.path === op.path) ||
        (f.kind === 'stat' && f.path === parentOf(op.path))
      );
    case 'a file added':
    case 'a file added below': {
      const added = `${op.path}/alibi-added.txt`;
      if (under(f.path, added)) return true;
      if ((f.kind === 'listing' || f.kind === 'stat') && f.path === op.path)
        return true;
      return DEEP.has(f.kind) && under(op.path, f.path);
    }
    default:
      return (
        under(f.path, op.path) ||
        under(target(f.path), op.path) ||
        above((k) => k === 'listing' || k === 'stat', op.path)
      );
  }
}

/**
 * The tests and files whose plain result differs. A file counts by itself
 * only when its own message changed or none of its tests did: its state
 * alone follows its tests.
 */
function changed(base: Out, now: Out, unstable: Set<string>): string[] {
  const keys = differ(view(base), view(now))
    .map((l) => l.slice(0, l.indexOf(': ')))
    .filter(
      (k) => (k.includes(' > ') || k.endsWith(' (file)')) && !unstable.has(k),
    );
  const tests = new Set(keys.filter((k) => !k.endsWith(' (file)')).map(specOf));
  const message = (s: string | undefined) => (s ?? '').replace(/^\S+ ?/, '');
  return keys.filter(
    (k) =>
      !k.endsWith(' (file)') ||
      !tests.has(specOf(k)) ||
      message(base.tests[k]) !== message(now.tests[k]),
  );
}

const specOf = (key: string) =>
  key.endsWith(' (file)') ? key.slice(0, -7) : key.slice(0, key.indexOf(' > '));

function sample<T>(xs: T[], n: number, seed = 7): T[] {
  if (ALL || xs.length <= n) return xs;
  let s = seed;
  const keyed = xs.map((x, i) => {
    s = (s * 1103515245 + 12345) % 2 ** 31;
    return { x, i, k: s };
  });
  return keyed
    .sort((a, b) => a.k - b.k)
    .slice(0, n)
    .sort((a, b) => a.i - b.i)
    .map((e) => e.x);
}

type Tally = {
  name: string;
  paths: number;
  changes: number;
  moved: number;
  findings: string[];
  outside: string[];
  through: { compared: number; differ: string[] };
  unread: { files: number; findings: string[] };
  reused: boolean;
  keyed: number;
  loaded: number;
};

async function check(
  name: string,
  dir: string,
  ws: string,
  o: Go,
  throughTool: number,
  every = ALL,
): Promise<Tally> {
  const tally: Tally = {
    name,
    paths: 0,
    changes: 0,
    moved: 0,
    findings: [],
    outside: [],
    through: { compared: 0, differ: [] },
    unread: { files: 0, findings: [] },
    reused: false,
    keyed: 0,
    loaded: 0,
  };
  const plain = { ...o, plugin: false };
  await go(dir, plain);
  const first = await go(dir, o);
  const t = first.tree!;
  const still = await go(dir, o);
  tally.reused = still.ran.length === 0;
  if (!tally.reused)
    note(
      `  ${name}: with nothing changed the tool still ran ${still.ran.join(', ')}`,
    );
  const kept = join(fresh('store'), 'store');
  cpSync(storeDir(dir), kept, { recursive: true });
  const base = await go(dir, plain);
  const again = await go(dir, plain);
  const unstable = new Set(changed(base, again, new Set()));
  if (unstable.size)
    note(
      `  ${name}: unstable between two plain runs: ${[...unstable].join('; ')}`,
    );
  const { r, loose } = facts(dir, t);
  const paths = new Set<string>();
  for (const fs of [...r.tests.values(), ...r.files.values()])
    for (const f of fs) paths.add(f.path);
  tally.paths = paths.size;
  appendFileSync(
    `${LOG}.details`,
    `${JSON.stringify({ name, tests: Object.fromEntries(r.tests), files: Object.fromEntries(r.files), loose: [...loose] })}\n`,
  );
  const applied: { op: Op; moved: string[]; found: boolean }[] = [];
  const project = relative(ws, dir);
  const targets = new Map<string, string>();
  const target = (path: string) => {
    let got = targets.get(path);
    if (got === undefined) {
      try {
        got = relative(realpathSync(ws), realpathSync(join(ws, path)));
      } catch {
        got = path;
      }
      targets.set(path, got);
    }
    return got;
  };
  const loadsOf = new Map<string, Set<string>>();
  const loads = (spec: string) => {
    let have = loadsOf.get(spec);
    if (have === undefined) {
      have = new Set(
        namedBy(t, spec, dir)
          .filter((n) => n.kind === 'file' || n.kind === 'other')
          .map((n) => relative(ws, join(dir, n.key.replace(/[?#].*$/, '')))),
      );
      loadsOf.set(spec, have);
    }
    return have;
  };
  const holders = [...paths].filter(
    (p) => p === '' || p === '.' || under(project, p),
  );
  if (holders.length)
    note(
      `  ${name}: not changed, they hold the project: ${holders.join(', ')}`,
    );
  const chosen = [...paths].filter((p) => !holders.includes(p)).sort();
  for (const path of every ? chosen : sample(chosen, SAMPLE)) {
    for (const op of ops(ws, path)) {
      tally.changes++;
      op.apply();
      let now: Out;
      try {
        now = await go(dir, plain);
      } finally {
        op.undo();
      }
      const moved = changed(base, now, unstable);
      if (moved.length) tally.moved++;
      const entry = { op, moved, found: false };
      applied.push(entry);
      for (const k of moved) {
        const spec = specOf(k);
        const file = (r.files.get(spec) ?? []).some((f) => sees(f, op, target));
        const test = (r.tests.get(k) ?? []).some((f) => sees(f, op, target));
        if (file || test || loose.has(k) || loose.has(spec)) continue;
        if (CONFIG.test(path)) {
          tally.keyed++;
          continue;
        }
        if (loads(spec).has(path)) {
          tally.loaded++;
          continue;
        }
        const line = `${name}: ${path} ${op.what}: ${k} changed (${base.tests[k] ?? 'absent'} -> ${now.tests[k] ?? 'absent'}); its record holds ${JSON.stringify(r.tests.get(k) ?? null)}, its file's ${JSON.stringify(r.files.get(spec) ?? null)}`;
        if (OUTSIDE.has(k)) tally.outside.push(line);
        else {
          tally.findings.push(line);
          entry.found = true;
        }
      }
    }
  }
  const pick = [
    ...applied.filter((a) => a.found),
    ...applied.filter((a) => !a.found && a.moved.length > 0),
    ...applied.filter((a) => a.moved.length === 0),
  ].slice(0, ALL ? applied.length : throughTool);
  for (const { op } of pick) {
    rmSync(storeDir(dir), { recursive: true, force: true });
    cpSync(kept, storeDir(dir), { recursive: true });
    op.apply();
    try {
      const tool = await go(dir, o);
      const p = await go(dir, plain);
      tally.through.compared++;
      const d = differ(view(tool), view(p));
      if (d.length)
        tally.through.differ.push(
          `${name}: ${op.path} ${op.what}: ${d.join('; ')}`,
        );
    } finally {
      op.undo();
    }
  }
  const named = new Set<string>();
  for (const p of paths) named.add(p);
  for (const f of t.p.files.keys()) named.add(relative(ws, join(dir, f)));
  for (const [, x] of t.p.resolve)
    if (x.k === 'other' || x.k === 'file')
      named.add(relative(ws, join(dir, x.path)));
  const candidates = filesUnder(dir)
    .map((f) => relative(ws, join(dir, f)))
    .filter(
      (f) => !named.has(f) && !CONFIG.test(f) && !f.includes('.alibi-aside'),
    );
  for (const path of every ? candidates : sample(candidates, SAMPLE, 11)) {
    tally.unread.files++;
    const abs = join(ws, path);
    const bytes = readFileSync(abs);
    writeFileSync(abs, Buffer.concat([bytes, Buffer.from('!')]));
    let now: Out;
    try {
      now = await go(dir, plain);
    } finally {
      writeFileSync(abs, bytes);
    }
    for (const k of changed(base, now, unstable)) {
      const line = `${name}: ${path}, named by no recording, a byte added: ${k} changed (${base.tests[k] ?? 'absent'} -> ${now.tests[k] ?? 'absent'})`;
      if (OUTSIDE.has(k)) tally.outside.push(line);
      else tally.unread.findings.push(line);
    }
  }
  return tally;
}

const show = (t: Tally) =>
  `${t.name}: ${t.paths} recorded paths, ${t.changes} changes (${t.moved} moved some result), ${t.findings.length} findings; allowed: ${t.keyed} results moved by an input of the key, ${t.loaded} by a file the spec file loads; through the tool ${t.through.compared} compared, ${t.through.differ.length} differ; unread files changed ${t.unread.files}, ${t.unread.findings.length} findings; outside the claim ${t.outside.length}`;

const report = (t: Tally) => {
  note(show(t));
  for (const f of t.findings) note(`  MISMATCH ${f}`);
  for (const f of t.through.differ) note(`  MISMATCH (through the tool) ${f}`);
  for (const f of t.unread.findings) note(`  MISMATCH (unrecorded read) ${f}`);
  for (const f of t.outside) note(`  outside ${f}`);
};

describe('what is read: a change to a file reaches only tests that recorded it, and nothing unrecorded changes a result', () => {
  it(
    'a hand-made project with a test per way of reading',
    { timeout: 900_000 },
    async () => {
      const { dir, ws, o } = handMade();
      const t = await check('hand-made', dir, ws, o, 8, true);
      report(t);
      expect(t.reused).toBe(true);
      expect(t.paths).toBeGreaterThan(10);
      expect([
        ...t.findings,
        ...t.through.differ,
        ...t.unread.findings,
      ]).toEqual([]);
    },
  );

  it.each([
    {
      name: 'packages/alibi',
      include: [
        'src/lib/parse.spec.ts',
        'src/lib/normal.spec.ts',
        'src/lib/words.spec.ts',
        'src/lib/scope.spec.ts',
        'src/lib/pick.spec.ts',
        'src/lib/sourcemap.spec.ts',
        'src/lib/written.spec.ts',
        'src/lib/stray.spec.ts',
        'src/lib/forms.spec.ts',
        'src/lib/summary.spec.ts',
      ],
      extra: {},
    },
    {
      name: 'packages/mesh/protocol',
      include: ['src/**/*.spec.ts'],
      extra: {},
    },
    {
      name: 'packages/translate-tools',
      include: ['src/**/*.spec.ts'],
      extra: { passWithNoTests: true },
    },
  ])(
    'a copy of $name',
    { timeout: 1_800_000 },
    async ({ name, include, extra }) => {
      const dir = copyPackage(name, 'rpkg');
      const ws = dir.slice(0, dir.length - name.length - 1);
      const t = await check(
        name,
        dir,
        ws,
        { test: { globals: true, environment: 'node', include, ...extra } },
        3,
      );
      report(t);
      expect([
        ...t.findings,
        ...t.through.differ,
        ...t.unread.findings,
      ]).toEqual([]);
    },
  );
});
