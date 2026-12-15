import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { knownGlobals } from './forms';
import { parse } from './parse';
import { record, type SpecRecord } from './record';
import { DECISION_FORMAT, decisionPath, type SpecDecision } from './decision';
import {
  FORMAT,
  Store,
  fresh as askedFresh,
  serialize,
  storeDir,
  type Entry,
} from './store';
import { summarize, type FileSummary } from './summary';
import { SOURCE_FACTS, tree, type Project } from './tree';

const OPTIONS = { known: knownGlobals(true), runnerGlobals: true };
const SPEC =
  "import { it } from 'vitest';\nconst n = 1;\nit('a', () => n);\nit('b', () => {});\n";
const STORE_MODULE = fileURLToPath(new URL('./store.ts', import.meta.url));

const summary = (text: string): FileSummary =>
  summarize(parse('a.spec.ts', text)!, OPTIONS);

function sample(): SpecRecord {
  const p: Project = {
    files: new Map([['a.spec.ts', summary(SPEC)]]),
    resolve: new Map([
      [
        'a.spec.ts\nvitest',
        { k: 'package', name: 'vitest', key: '5.1.0', inlined: false },
      ],
    ]),
    specs: ['a.spec.ts'],
    setup: [],
    facts: SOURCE_FACTS,
  };
  const t = tree(p);
  const [a, b] = t.registered('a.spec.ts') as [string, string];
  const test = (name: string, cb: string) => ({
    task: name,
    name,
    suite: [],
    cb,
    window: true,
    skipped: false,
    concurrent: false,
    fns: [cb],
    expands: [],
    unnamed: false,
    access: {},
    timedOut: false,
  });
  return record(
    t,
    'a.spec.ts',
    {
      spec: 'a.spec.ts',
      tests: { a: test('a', a), b: test('b', b) },
      order: ['a', 'b'],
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
    },
    new Map([
      ['a', { state: 'pass', errors: [] }],
      [
        'b',
        { state: 'fail', errors: [{ name: 'AssertionError', message: 'no' }] },
      ],
    ]),
    undefined,
    3,
    { run: 'full', pin: false },
  );
}

const P = 'proj';
const entry = (): Entry => ({
  record: sample(),
  tree: { type: 'suite', tasks: [{ id: 't-a' }, { id: 't-b' }] },
  tasks: { a: 't-a', b: 't-b' },
});

let root: string;
let n = 0;
const fresh = () => new Store(join(root, `s${n++}`));

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'alibi-store-'));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Runs a node script under a time limit; resolves with its exit code. */
function node(
  script: string,
  args: string[],
  ms: number,
): Promise<number | null> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [script, ...args], {
      stdio: ['ignore', 'ignore', 'inherit'],
      timeout: ms,
    });
    child.on('error', fail);
    child.on('exit', (code) => done(code));
  });
}

describe('the store', () => {
  it('lives under node_modules/.cache/alibi of the root', () => {
    expect(storeDir('/w')).toBe(join('/w', 'node_modules', '.cache', 'alibi'));
  });

  it('an entry, a summary and a tree written and read back are the same value; the key is the project and the spec', () => {
    const s = fresh();
    const rec = entry();
    s.writeEntry(P, 'a.spec.ts', rec);
    expect(s.entry(P, 'a.spec.ts')).toStrictEqual(rec);
    expect(s.entry(P, 'b.spec.ts')).toBeUndefined();
    expect(s.entry('other', 'a.spec.ts')).toBeUndefined();
    const sum = summary(SPEC);
    s.writeSummaries(new Map([['k1', sum]]));
    expect(s.summary('k1')).toStrictEqual(sum);
    const units = new Map([
      ['fn:a.ts#f', 'x'],
      ['statements:a.ts', 'y'],
    ]);
    s.writeTree(units);
    expect(s.tree()).toStrictEqual(units);
  });

  it('keeps the tree of each project root apart, a step key by its id, and whether an entry holds the output', () => {
    const s = fresh();
    const a = new Map([['fn:a.ts#f', 'x']]);
    const b = new Map([['fn:b.ts#g', 'y']]);
    s.writeTree(a, 'pkgs/a');
    s.writeTree(b, 'pkgs/b');
    expect([s.tree('pkgs/a'), s.tree('pkgs/b'), s.tree()]).toStrictEqual([
      a,
      b,
      undefined,
    ]);
    s.writeStep('before\ncheck\np', 'k1');
    expect([s.step('before\ncheck\np'), s.step('after\ncheck\np')]).toEqual([
      'k1',
      undefined,
    ]);
    s.writeEntry(P, 'a.spec.ts', { ...entry(), output: true });
    expect(s.entry(P, 'a.spec.ts')?.output).toBe(true);
    s.writeEntry(P, 'a.spec.ts', { ...entry(), output: false });
    expect(s.entry(P, 'a.spec.ts')).not.toHaveProperty('output');
  });

  it('the same value gives the same bytes, whatever the order of its keys', () => {
    const one = fresh();
    const two = fresh();
    const rec = entry();
    one.writeEntry(P, 'a.spec.ts', rec);
    const bytes = readFileSync(one.entryPath(P, 'a.spec.ts'));
    one.writeEntry(P, 'a.spec.ts', rec);
    expect(readFileSync(one.entryPath(P, 'a.spec.ts'))).toEqual(bytes);
    const reverse = (x: unknown): unknown =>
      Array.isArray(x)
        ? x.map(reverse)
        : x !== null && typeof x === 'object'
          ? Object.fromEntries(
              Object.entries(x)
                .reverse()
                .map(([k, v]) => [k, reverse(v)]),
            )
          : x;
    const reversed = reverse(rec) as Entry;
    expect(Object.keys(reversed.record)).not.toEqual(Object.keys(rec.record));
    two.writeEntry(P, 'a.spec.ts', reversed);
    expect(readFileSync(two.entryPath(P, 'a.spec.ts'))).toEqual(bytes);
    expect(serialize({ b: 1, a: [{ d: 1, c: 2 }] })).toBe(
      '{"a":[{"c":2,"d":1}],"b":1}\n',
    );
  });

  it('kept answers are one file per project, written with one rename; another format, project or shape reads as nothing', () => {
    const s = fresh();
    const kept = {
      env: 'e1',
      files: ['../shared/o.ts', 'src/a.ts'],
      reached: ['../shared/o.ts'],
      answers: {
        'src/a.ts\n./b': { id: '/w/p/src/b.ts' },
        'src/a.ts\nfs': { id: 'fs' },
        'src/a.ts\npkg': { id: '/w/node_modules/pkg/i.js', externalized: true },
        'src/a.ts\n./nope': null,
      },
    };
    expect(s.resolutions(P)).toBeUndefined();
    s.writeResolutions(P, kept);
    expect(s.resolutions(P)).toStrictEqual(kept);
    expect(s.resolutions('other')).toBeUndefined();
    expect(readdirSync(join(s.dir, 'resolutions'))).toEqual([
      basename(s.resolutionsPath(P)),
    ]);
    const path = s.resolutionsPath(P);
    const held = JSON.parse(readFileSync(path, 'utf8'));
    writeFileSync(path, JSON.stringify({ ...held, project: 'other' }));
    expect(s.resolutions(P)).toBeUndefined();
    writeFileSync(path, JSON.stringify({ ...held, files: [1] }));
    expect(s.resolutions(P)).toBeUndefined();
    writeFileSync(path, JSON.stringify({ ...held, format: FORMAT + 1 }));
    expect(s.resolutions(P)).toBeUndefined();
    s.writeResolutions(P, kept);
    expect(s.resolutions(P)).toStrictEqual(kept);
    writeFileSync(join(s.dir, 'format'), `${FORMAT + 1}\n`);
    expect(s.resolutions(P)).toBeUndefined();
  });

  it('an entry keeps the environment key it was made under; the listing of kept answers is read back', () => {
    const s = fresh();
    const rec = { ...entry(), env: 'k1' };
    s.writeEntry(P, 'a.spec.ts', rec);
    expect(s.entry(P, 'a.spec.ts')).toStrictEqual(rec);
    s.writeEntry(P, 'b.spec.ts', entry());
    expect(s.entry(P, 'b.spec.ts')).not.toHaveProperty('env');
    const kept = { env: 'e', files: [], reached: [], answers: {} };
    expect(s.listing(P)).toBeUndefined();
    s.writeResolutions(P, kept, 'l1');
    expect(s.listing(P)).toBe('l1');
    expect(s.resolutions(P)).toStrictEqual(kept);
    expect(s.listing('other')).toBeUndefined();
  });

  it('a project keeps its current environment key and the one before it, each with its parts', () => {
    const s = fresh();
    const k = (key: string): { key: string; parts: [string, string][] } => ({
      key,
      parts: [
        ['alibi', `a-${key}`],
        ['file tsconfig.json', key],
      ],
    });
    expect(s.envs(P)).toBeUndefined();
    s.writeEnv(P, k('one'));
    expect(s.envs(P)).toStrictEqual({ current: k('one') });
    s.writeEnv(P, k('one'));
    expect(s.envs(P)).toStrictEqual({ current: k('one') });
    s.writeEnv(P, k('two'));
    expect(s.envs(P)).toStrictEqual({ current: k('two'), previous: k('one') });
    s.writeEnv(P, k('three'));
    expect(s.envs(P)).toStrictEqual({
      current: k('three'),
      previous: k('two'),
    });
    expect(s.envs('other')).toBeUndefined();
    const path = s.envsPath(P);
    const held = JSON.parse(readFileSync(path, 'utf8'));
    writeFileSync(path, JSON.stringify({ ...held, current: { key: 1 } }));
    expect(s.envs(P)).toBeUndefined();
    writeFileSync(path, JSON.stringify({ ...held, project: 'other' }));
    expect(s.envs(P)).toBeUndefined();
  });

  it('the stamps of hashed files are read back; one of another shape is left out', () => {
    const s = fresh();
    expect(s.stats()).toEqual({});
    const stamp = { size: '1', mtime: '2', ctime: '3', ino: '4', hash: 'h' };
    s.writeStats({ '/w/a': stamp, '/w/b': { ...stamp, links: ['./c.json'] } });
    expect(s.stats()).toStrictEqual({
      '/w/a': stamp,
      '/w/b': { ...stamp, links: ['./c.json'] },
    });
    const path = join(s.dir, 'stats.json');
    const held = JSON.parse(readFileSync(path, 'utf8'));
    held.stamps['/w/a'] = { ...stamp, size: 1 };
    writeFileSync(path, JSON.stringify(held));
    expect(Object.keys(s.stats())).toEqual(['/w/b']);
  });

  it('the mark that the cache is off is set, read, and taken off again', () => {
    const s = fresh();
    expect(s.off()).toBe(false);
    s.setOff(true);
    expect(s.off()).toBe(true);
    expect(new Store(s.dir).off()).toBe(true);
    s.setOff(false);
    expect(s.off()).toBe(false);
    s.setOff(false);
    expect(s.off()).toBe(false);
  });

  it('another format reads as empty and is replaced on the next write', () => {
    const s = fresh();
    s.writeEntry(P, 'a.spec.ts', entry());
    s.writeSummaries(new Map([['k1', summary(SPEC)]]));
    writeFileSync(join(s.dir, 'format'), `${FORMAT + 1}\n`);
    expect([s.entry(P, 'a.spec.ts'), s.summary('k1'), s.tree()]).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    s.writeEntry(P, 'b.spec.ts', entry());
    expect(readFileSync(join(s.dir, 'format'), 'utf8')).toBe(`${FORMAT}\n`);
    expect(s.entry(P, 'a.spec.ts')).toBeUndefined();
    expect(s.entry(P, 'b.spec.ts')).toStrictEqual(entry());
    expect(readdirSync(join(s.dir, 'summaries'))).toEqual([]);
  });

  it('a record file of another format, another spec or another project, or with no task ids, is no record', () => {
    const s = fresh();
    s.writeEntry(P, 'a.spec.ts', entry());
    const path = s.entryPath(P, 'a.spec.ts');
    const held = JSON.parse(readFileSync(path, 'utf8'));
    writeFileSync(path, JSON.stringify({ ...held, format: FORMAT + 1 }));
    expect(s.entry(P, 'a.spec.ts')).toBeUndefined();
    writeFileSync(path, JSON.stringify({ ...held, spec: 'other.spec.ts' }));
    expect(s.entry(P, 'a.spec.ts')).toBeUndefined();
    writeFileSync(path, JSON.stringify({ ...held, project: 'other' }));
    expect(s.entry(P, 'a.spec.ts')).toBeUndefined();
    const { tasks: _, ...noTasks } = held;
    writeFileSync(path, JSON.stringify(noTasks));
    expect(s.entry(P, 'a.spec.ts')).toBeUndefined();
    writeFileSync(path, JSON.stringify(held));
    expect(s.entry(P, 'a.spec.ts')).toStrictEqual(entry());
  });

  it('a file cut in half reads as no record, not as an error', () => {
    const s = fresh();
    s.writeEntry(P, 'a.spec.ts', entry());
    const path = s.entryPath(P, 'a.spec.ts');
    const text = readFileSync(path, 'utf8');
    writeFileSync(path, text.slice(0, Math.floor(text.length / 2)));
    expect(s.entry(P, 'a.spec.ts')).toBeUndefined();
    writeFileSync(join(s.dir, 'tree.json'), '{"format":');
    expect(s.tree()).toBeUndefined();
    expect(
      new Store(join(root, 'never')).entry(P, 'a.spec.ts'),
    ).toBeUndefined();
  });

  it('clear empties the store', () => {
    const s = fresh();
    s.writeEntry(P, 'a.spec.ts', entry());
    s.writeSummaries(new Map([['k1', summary(SPEC)]]));
    s.writeTree(new Map([['u', 'x']]));
    s.clear();
    expect(readdirSync(s.dir)).toEqual([]);
    expect([s.entry(P, 'a.spec.ts'), s.summary('k1'), s.tree()]).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    new Store(join(root, 'absent')).clear();
  });

  it('summaries no longer named are dropped on write; a write in progress is left alone', () => {
    const s = fresh();
    const sum = summary(SPEC);
    s.writeSummaries(
      new Map([
        ['k1', sum],
        ['k2', sum],
      ]),
    );
    const temp = join(s.dir, 'summaries', 'k9.json.tmp-1-abc');
    writeFileSync(temp, '{');
    s.writeSummaries(
      new Map([
        ['k2', sum],
        ['k3', sum],
      ]),
    );
    expect([s.summary('k1'), s.summary('k2'), s.summary('k3')]).toEqual([
      undefined,
      sum,
      sum,
    ]);
    expect(readdirSync(join(s.dir, 'summaries')).sort()).toEqual([
      'k2.json',
      'k3.json',
      'k9.json.tmp-1-abc',
    ]);
  });

  it('the files a plugin read are kept beside the summary, by its hash, and go with it', () => {
    const s = fresh();
    const sum = summary(SPEC);
    expect(s.watched('k1')).toBeUndefined();
    s.writeSummaries(
      new Map([
        ['k1', sum],
        ['k2', sum],
      ]),
    );
    s.writeWatched(
      new Map([
        ['k1', ['side.txt']],
        ['k2', []],
      ]),
    );
    expect([s.watched('k1'), s.watched('k2'), s.watched('k3')]).toEqual([
      ['side.txt'],
      [],
      undefined,
    ]);
    writeFileSync(
      join(s.dir, 'watched', 'k3.json'),
      '{"format":1,"key":"k3","files":[]}',
    );
    expect(s.watched('k3')).toBeUndefined();
    s.writeSummaries(new Map([['k2', sum]]));
    expect([s.watched('k1'), s.watched('k2')]).toEqual([undefined, []]);
  });

  it('a list of an import that is not source has no summary and stays while the run names it', () => {
    const s = fresh();
    const sum = summary(SPEC);
    s.writeSummaries(new Map([['k1', sum]]));
    s.writeWatched(
      new Map([
        ['k1', ['side.txt']],
        ['css', ['b.css']],
      ]),
    );
    s.writeSummaries(new Map([['k1', sum]]), new Set(['css']));
    expect([s.watched('k1'), s.watched('css')]).toEqual([
      ['side.txt'],
      ['b.css'],
    ]);
    expect(s.summary('css')).toBeUndefined();
    s.writeSummaries(new Map([['k1', sum]]));
    expect(s.watched('css')).toBeUndefined();
  });

  it('a store of one project keeps its workspace-wide files apart; records stay keyed by project and spec', () => {
    const dir = join(root, `s${n++}`);
    const a = new Store(dir, 'a');
    const b = new Store(dir, 'b');
    const all = new Store(dir);
    expect([a.countRun(), a.countRun(), b.countRun()]).toEqual([1, 2, 1]);
    expect([a.runs(), b.runs(), all.runs()]).toEqual([2, 1, 0]);
    a.writeTree(new Map([['fn:x.ts#x', 'a']]));
    b.writeTree(new Map([['fn:x.ts#x', 'b']]));
    expect([a.tree()?.get('fn:x.ts#x'), b.tree()?.get('fn:x.ts#x')]).toEqual([
      'a',
      'b',
    ]);
    expect(all.tree()).toBeUndefined();
    a.writeSummaries(new Map([['ha', summary(SPEC)]]));
    b.writeSummaries(new Map([['hb', summary(SPEC)]]));
    expect([a.summary('ha'), b.summary('hb')]).toEqual([
      summary(SPEC),
      summary(SPEC),
    ]);
    expect([a.summary('hb'), b.summary('ha')]).toEqual([undefined, undefined]);
    const stamp = { size: '1', mtime: '1', ctime: '1', ino: '1', hash: 'h' };
    a.writeStats({ '/a': stamp });
    b.writeStats({ '/b': stamp });
    expect([Object.keys(a.stats()), Object.keys(b.stats())]).toEqual([
      ['/a'],
      ['/b'],
    ]);
    a.setOff(true);
    expect([a.off(), b.off(), all.off()]).toEqual([true, false, false]);
    a.writeEntry('p', 'a.spec.ts', entry());
    expect(b.entry('p', 'a.spec.ts')).toEqual(entry());
  });

  it('one spec file in two projects is two entries', () => {
    const s = fresh();
    const one = entry();
    const two = { ...entry(), tasks: { a: 'u-a', b: 'u-b' } };
    s.writeEntry('p1', 'a.spec.ts', one);
    s.writeEntry('p2', 'a.spec.ts', two);
    expect(s.entryPath('p1', 'a.spec.ts')).not.toBe(
      s.entryPath('p2', 'a.spec.ts'),
    );
    expect([s.entry('p1', 'a.spec.ts'), s.entry('p2', 'a.spec.ts')]).toEqual([
      one,
      two,
    ]);
  });

  it('a store of the format before reads as empty', () => {
    const s = fresh();
    s.writeEntry(P, 'a.spec.ts', entry());
    s.countRun();
    writeFileSync(join(s.dir, 'format'), '10\n');
    expect([s.entry(P, 'a.spec.ts'), s.runs()]).toEqual([undefined, 0]);
    expect(FORMAT).toBe(11);
  });

  it('keeps, per project, the module a plugin served without the marks and the environment key it was seen under', () => {
    const s = fresh();
    expect(s.unmarked(P)).toBeUndefined();
    s.writeUnmarked(P, 'env-1', 'src/a.ts');
    expect(new Store(s.dir).unmarked(P)).toEqual({
      env: 'env-1',
      module: 'src/a.ts',
    });
    expect(s.unmarked('other')).toBeUndefined();
    writeFileSync(join(s.dir, 'format'), '10\n');
    expect(s.unmarked(P)).toBeUndefined();
  });

  it('the run counter reads as 0, counts one more each time, and is read by another instance', () => {
    const s = fresh();
    expect(s.runs()).toBe(0);
    expect([s.countRun(), s.countRun()]).toEqual([1, 2]);
    expect(new Store(s.dir).runs()).toBe(2);
    writeFileSync(join(s.dir, 'runs'), 'x');
    expect(s.runs()).toBe(0);
  });

  it('a run folder holds the decision files under their path and is removed whole', () => {
    const s = fresh();
    const run = s.openRun();
    const other = s.openRun();
    expect(run).not.toBe(other);
    expect(run.startsWith(join(s.dir, 'run', `${process.pid}-`))).toBe(true);
    const decision: SpecDecision = {
      format: DECISION_FORMAT,
      places: { '3:1': 'u' },
      tests: { a: { cb: 'u', replay: { id: 't-a' } }, b: {} },
    };
    const path = decisionPath(run, P, '/abs/a.spec.ts');
    s.writeDecision(path, decision);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(decision);
    expect(readdirSync(run)).toEqual([path.slice(run.length + 1)]);
    s.closeRun(run);
    expect([existsSync(run), existsSync(other)]).toEqual([false, true]);
    expect(() => s.closeRun(s.dir)).toThrow(/no run folder/);
    expect(() =>
      s.writeDecision(decisionPath(s.dir, P, 'x'), decision),
    ).toThrow(/no run folder/);
    expect(existsSync(s.dir)).toBe(true);
  });

  it("an add-on's folder reads a text back by its id", () => {
    const s = fresh();
    const f = s.addon('angular');
    expect(f.read('a')).toBeUndefined();
    f.write('a', 'text a');
    expect(f.read('a')).toBe('text a');
    expect(s.addon('angular').read('a')).toBe('text a');
    f.write('a', 'text b');
    expect(f.read('a')).toBe('text b');
  });

  it("an add-on's folder does not read a text of another id or another format", () => {
    const s = fresh();
    const f = s.addon('angular');
    f.write('a', 'text a');
    expect(f.read('b')).toBeUndefined();
    expect(s.addon('other').read('a')).toBeUndefined();
    const dir = join(s.dir, 'addons', 'angular');
    const [file] = readdirSync(dir);
    const path = join(dir, file!);
    const held = JSON.parse(readFileSync(path, 'utf8')) as object;
    writeFileSync(path, JSON.stringify({ ...held, id: 'b' }));
    expect(f.read('a')).toBeUndefined();
    writeFileSync(path, JSON.stringify({ ...held, format: FORMAT - 1 }));
    expect(f.read('a')).toBeUndefined();
    writeFileSync(path, JSON.stringify(held));
    expect(f.read('a')).toBe('text a');
  });

  it("two scopes do not see each other's texts in an add-on's folder", () => {
    const dir = join(root, `s${n++}`);
    const p = new Store(dir, 'p').addon('angular');
    const q = new Store(dir, 'q').addon('angular');
    const none = new Store(dir).addon('angular');
    p.write('a', 'of p');
    q.write('a', 'of q');
    expect([p.read('a'), q.read('a'), none.read('a')]).toEqual([
      'of p',
      'of q',
      undefined,
    ]);
    expect(p.all()).toEqual([['a', 'of p']]);
  });

  it("an add-on's folder lists every text that reads and drops a file that does not; it removes a text by id", () => {
    const s = fresh();
    const f = s.addon('angular');
    expect(f.all()).toEqual([]);
    f.write('b', 'text b');
    f.write('a', 'text a');
    const dir = join(s.dir, 'addons', 'angular');
    writeFileSync(join(dir, 'broken.json'), '{');
    writeFileSync(join(dir, 'next.json.tmp-1-abc'), '{');
    expect(f.all()).toEqual([
      ['a', 'text a'],
      ['b', 'text b'],
    ]);
    expect(readdirSync(dir)).toContain('broken.json');
    f.sweep();
    expect(readdirSync(dir)).not.toContain('broken.json');
    expect(readdirSync(dir)).toContain('next.json.tmp-1-abc');
    expect(f.all()).toEqual([
      ['a', 'text a'],
      ['b', 'text b'],
    ]);
    f.remove('a');
    f.remove('c');
    expect(f.all()).toEqual([['b', 'text b']]);
    expect(f.read('a')).toBeUndefined();
  });

  it('opening a run removes the folders untouched for a day, and no younger one', () => {
    const s = fresh();
    const mine = s.openRun();
    const stale = join(s.dir, 'run', '1-old');
    const young = join(s.dir, 'run', '2-young');
    mkdirSync(stale);
    mkdirSync(young);
    writeFileSync(join(stale, 'x.json'), '{}');
    const now = Date.now();
    const ago = (ms: number) => new Date(now - ms);
    utimesSync(stale, ago(25 * 3600_000), ago(25 * 3600_000));
    utimesSync(young, ago(23 * 3600_000), ago(23 * 3600_000));
    const next = s.openRun(now);
    expect(readdirSync(join(s.dir, 'run')).sort()).toEqual(
      [mine, young, next].map((p) => p.slice(p.lastIndexOf('/') + 1)).sort(),
    );
  });
});

const WRITER = `
const [, , module, dir, mode, prefix, count] = process.argv;
const { Store } = await import(module);
const s = new Store(dir);
const big = (tag) => ({ tag, pad: tag.repeat(200000) });
for (let i = 0; i < Number(count); i++) {
  if (mode === 'many') s.writeEntry('p', prefix + i + '.spec.ts', { record: { owner: prefix, i }, tree: null, tasks: {} });
  else s.writeEntry('p', 'same.spec.ts', { record: big(i % 2 === 0 ? 'x' : 'y'), tree: null, tasks: {} });
}
`;

describe('the store beside other processes (node child processes, 60 s limit each)', () => {
  const script = () => {
    const path = join(root, 'writer.mjs');
    writeFileSync(path, WRITER);
    return path;
  };

  it('a reader looping beside a writer never sees a half-written file', async () => {
    const s = fresh();
    const writer = node(
      script(),
      [STORE_MODULE, s.dir, 'same', '', '400'],
      60_000,
    );
    let done = false;
    void writer.then(() => (done = true));
    const seen = new Set<string>();
    let reads = 0;
    while (!done) {
      for (let k = 0; k < 20; k++) {
        let text: string;
        try {
          text = readFileSync(s.entryPath('p', 'same.spec.ts'), 'utf8');
        } catch {
          continue;
        }
        reads++;
        const got = JSON.parse(text) as {
          record: { tag: string; pad: string };
        };
        expect(got.record.pad).toBe(got.record.tag.repeat(200000));
        seen.add(got.record.tag);
      }
      await new Promise((r) => setImmediate(r));
    }
    expect(await writer).toBe(0);
    expect(reads).toBeGreaterThan(10);
    expect([...seen].sort()).toEqual(['x', 'y']);
  }, 70_000);

  it('two processes each writing 1,000 records of their own lose none', async () => {
    const s = fresh();
    const path = script();
    const codes = await Promise.all([
      node(path, [STORE_MODULE, s.dir, 'many', 'p', '1000'], 60_000),
      node(path, [STORE_MODULE, s.dir, 'many', 'q', '1000'], 60_000),
    ]);
    expect(codes).toEqual([0, 0]);
    for (const owner of ['p', 'q'])
      for (let i = 0; i < 1000; i++)
        expect(s.entry('p', `${owner}${i}.spec.ts`)?.record).toEqual({
          owner,
          i,
        });
    expect(
      readdirSync(join(s.dir, 'records')).filter((f) => !f.endsWith('.json')),
    ).toEqual([]);
  }, 70_000);
});

describe('ALIBI_FRESH', () => {
  it('is asked by ALIBI_FRESH set to anything but empty, 0 or false', () => {
    expect(askedFresh({})).toBe(false);
    for (const v of ['', '0', 'false'])
      expect(askedFresh({ ALIBI_FRESH: v })).toBe(false);
    for (const v of ['1', 'true', 'yes'])
      expect(askedFresh({ ALIBI_FRESH: v })).toBe(true);
  });
});
