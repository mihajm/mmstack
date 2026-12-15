import { spawn } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Writable } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import type { Plugin } from 'vite';
import { createVitest } from 'vitest/node';
import type {
  InlineConfig,
  JsonTestResults,
  Reporter,
  TestSpecification,
  TestUserConfig,
  Vitest,
} from 'vitest/node';
import { alibi, type Options } from './plugin';
import { SUMMARY_WORDS, type StoredTask } from './report';
import { VERSION, relativeOnly } from './plugin';
import { INTERNALS } from './internals';
import { Session, WORDS, linksUnder, projectTree } from './run';
import { Store, storeDir } from './store';

const MODULES = resolve(import.meta.dirname, '../../../../node_modules');
const PLUGIN = resolve(import.meta.dirname, 'plugin.ts');

type Files = Record<string, string>;

/** A real `node_modules` of links to the worktree's entries: the store lands in the project, not the worktree. */
function modules(dir: string) {
  mkdirSync(join(dir, 'node_modules'));
  for (const name of readdirSync(MODULES))
    if (!name.startsWith('.') || name === '.bin' || name === '.pnpm')
      symlinkSync(join(MODULES, name), join(dir, 'node_modules', name));
}

function write(dir: string, files: Files) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

function project(files: Files): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-run-')));
  modules(dir);
  write(dir, { 'package.json': '{ "type": "module" }\n', ...files });
  return dir;
}

const edit = (dir: string, path: string, from: string, to: string) => {
  const text = readFileSync(join(dir, path), 'utf8');
  if (!text.includes(from)) throw new Error(`${path} holds no ${from}`);
  writeFileSync(join(dir, path), text.replace(from, to));
};

/** Appends what happened to the run's log file: a spec file loaded, a test body ran. */
const LOG = [
  "import { appendFileSync } from 'node:fs';",
  "const log = (s: string) => appendFileSync(process.env['LOADS']!, `${s}\\n`);",
].join('\n');

const spec = (name: string, body: string) =>
  `${LOG}\nimport { afterAll, beforeAll, describe, expect, it } from 'vitest';\nlog('load ${name}');\n${body}\n`;

/** A test that logs its own name when its body runs. */
const t = (name: string, check = 'expect(1).toBe(1);', how = 'it') =>
  `${how}('${name}', () => { log('ran ${name}'); ${check} });`;

type Go = {
  plugin?: boolean;
  options?: Options;
  test?: InlineConfig;
  filters?: string[];
  before?: Plugin[];
  watch?: boolean;
  cli?: TestUserConfig;
  /** Set in the main process for the run, so workers and a second instance inherit it. */
  env?: Record<string, string>;
};

type Test = { status: string; messages: string[] };

type Out = {
  code: number | string | undefined;
  out: string;
  /** Modules that logged their loading, each once, sorted. */
  loaded: string[];
  /** Test bodies that ran, sorted. */
  ran: string[];
  /** The log as written, in the order workers of both instances wrote it. */
  sequence: string[];
  /** Each test's `meta` as the json reporter wrote it. */
  metas: Record<string, string>;
  tests: Record<string, Test>;
  totals: Record<string, number | boolean>;
  vitest: Vitest;
  junit: Record<string, string>;
};

/** What one run left behind: its log and its json report. */
function read(dir: string, json: string, loads: string) {
  const log = existsSync(loads)
    ? readFileSync(loads, 'utf8').split('\n').filter(Boolean)
    : [];
  const report = JSON.parse(readFileSync(json, 'utf8')) as JsonTestResults;
  const tests: Record<string, Test> = {};
  const metas: Record<string, string> = {};
  for (const f of report.testResults) {
    const file = f.name.slice(dir.length + 1);
    tests[`${file} (file)`] = {
      status: f.status,
      messages: f.message === '' ? [] : [f.message.split('\n')[0]!],
    };
    for (const a of f.assertionResults)
      metas[`${file} > ${a.fullName}`] = JSON.stringify(a.meta ?? {});
    for (const a of f.assertionResults)
      tests[`${file} > ${a.fullName}`] = {
        status: a.status,
        messages: (a.failureMessages ?? []).map((m) => m.split('\n')[0]!),
      };
  }
  const { numTotalTests, numPassedTests, numFailedTests } = report;
  const { numPendingTests, numTodoTests, success } = report;
  return {
    sequence: log,
    metas,
    loaded: [
      ...new Set(
        log.filter((l) => l.startsWith('load ')).map((l) => l.slice(5)),
      ),
    ].sort(),
    ran: log
      .filter((l) => l.startsWith('ran '))
      .map((l) => l.slice(4))
      .sort(),
    tests,
    totals: {
      numTotalTests,
      numPassedTests,
      numFailedTests,
      numPendingTests,
      numTodoTests,
      success,
    },
  };
}

let runs = 0;

async function go(dir: string, o: Go = {}): Promise<Out> {
  const n = ++runs;
  let out = '';
  const sink = new Writable({
    write(chunk, _e, done) {
      out += String(chunk);
      done();
    },
  });
  const json = join(dir, `.r${n}.json`);
  const xml = join(dir, `.r${n}.xml`);
  const loads = join(dir, '.loads.txt');
  writeFileSync(loads, '');
  const exitCode = process.exitCode;
  process.exitCode = undefined;
  const env = Object.entries(o.env ?? {});
  for (const [k, value] of env) process.env[k] = value;
  const v = await createVitest(
    {
      root: dir,
      config: false,
      watch: o.watch ?? false,
      reporters: ['default', 'json', 'junit'],
      outputFile: { json, junit: xml },
      ...o.cli,
    },
    {
      plugins: [
        ...(o.before ?? []),
        ...(o.plugin === false ? [] : [alibi(o.options)]),
      ],
      cacheDir: join(dir, `.vite${n}`),
      logLevel: 'silent',
      test: {
        include: ['**/*.spec.ts'],
        fsModuleCache: false,
        maxWorkers: 2,
        slowTestThreshold: Infinity,
        env: { LOADS: loads },
        ...o.test,
      },
    },
    { stdout: sink, stderr: sink },
  );
  let code: Out['code'];
  try {
    await v.start(o.filters ?? []);
  } finally {
    await v.close();
    code = process.exitCode;
    process.exitCode = exitCode;
    for (const [k] of env) delete process.env[k];
  }
  return {
    ...read(dir, json, loads),
    code,
    out,
    vitest: v,
    junit: junitOf(xml),
  };
}

/** Per test case of the junit file: its state and the first line of its message; the totals; what it printed. */
function junitOf(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  const xml = readFileSync(path, 'utf8');
  const head =
    /<testsuites [^>]*tests="(\d+)" failures="(\d+)" errors="(\d+)"/.exec(xml);
  const out: Record<string, string> = {
    '(totals)': head ? head.slice(1).join(' ') : 'none',
  };
  const cases =
    /<testcase classname="([^"]*)" name="([^"]*)"[^>]*>([\s\S]*?)<\/testcase>/g;
  for (const m of xml.matchAll(cases)) {
    const body = m[3] ?? '';
    const f = /<(failure|skipped|error)(?: message="([^"]*)")?/.exec(body);
    const said = /<system-out>([\s\S]*?)<\/system-out>/.exec(body)?.[1]?.trim();
    out[`${m[1]} > ${m[2]}`] = [
      f ? `${f[1]} ${(f[2] ?? '').split('&#xA;')[0]}` : 'passed',
      ...(said === undefined ? [] : [said]),
    ].join(' | ');
  }
  return out;
}

/** The default reporter's lines about files, tests, failures and printed output, in any order, without timings. */
const printed = (o: Out) =>
  o.out
    .split('\n')
    .map((l) =>
      stripVTControlCharacters(l)
        .replace(/ \d+(\.\d+)?m?s\b/g, '')
        .replace(/(\.spec\.ts):\d+ >/, '$1 >')
        .trimEnd(),
    )
    .filter((l) =>
      /^\s*(Test Files|Tests|FAIL|×|✓|↓|stdout \||stderr \||printed )/.test(l),
    )
    .sort();

const view = (o: Out) => ({ code: o.code, totals: o.totals, tests: o.tests });

/** As `view`, and what the default and junit reporters said. */
const fullView = (o: Out) => ({
  ...view(o),
  junit: o.junit,
  printed: printed(o),
});

/** A run with the tool, then a plain run of the same files without it: states, messages, totals, exit code. */
async function both(dir: string, o: Go = {}): Promise<Out> {
  const tool = await go(dir, o);
  const plain = await go(dir, { ...o, plugin: false });
  expect(view(tool)).toEqual(view(plain));
  return tool;
}

const entries = (dir: string) => {
  const records = join(storeDir(dir), 'records');
  return existsSync(records) ? readdirSync(records).sort() : [];
};

const summary = (o: Out) =>
  o.out.split('\n').filter((l) => l.endsWith(SUMMARY_WORDS));

const LIB = [
  "import { appendFileSync } from 'node:fs';",
  "appendFileSync(process.env['LOADS']!, 'load lib\\n');",
  'export function one() { return 1; }',
  'export function two() { return 2; }',
  'export const top = 3;',
  '',
].join('\n');

const A = spec(
  'a',
  [
    "import { one, two } from './lib';",
    t('a one first', 'expect(one()).toBe(1);'),
    t('a one second', 'expect(one() + 1).toBe(2);'),
    t('a two', 'expect(two()).toBe(2);'),
  ].join('\n'),
);

const B = spec(
  'b',
  ["import { top } from './lib';", t('b top', 'expect(top).toBe(3);')].join(
    '\n',
  ),
);

describe(
  'a run with the tool against a plain run of the same files',
  { timeout: 120_000 },
  () => {
    it('runs everything with an empty store, then loads no spec file when nothing changed', async () => {
      const dir = project({ 'lib.ts': LIB, 'a.spec.ts': A, 'b.spec.ts': B });
      const first = await both(dir);
      expect(first.ran).toEqual([
        'a one first',
        'a one second',
        'a two',
        'b top',
      ]);
      expect(entries(dir)).toHaveLength(2);
      expect(summary(first)).toEqual([]);
      const second = await both(dir);
      expect(second.loaded).toEqual([]);
      expect(second.ran).toEqual([]);
      expect(summary(second)).toEqual([`0 ran, 4 ${SUMMARY_WORDS}`]);
    });

    it('runs exactly the two tests an edited function reaches, replays the third, and loads no other file', async () => {
      const dir = project({ 'lib.ts': LIB, 'a.spec.ts': A, 'b.spec.ts': B });
      await go(dir);
      edit(dir, 'lib.ts', 'return 1;', 'return 5;');
      const r = await both(dir);
      expect(r.loaded).toEqual(['a', 'lib']);
      expect(r.ran).toEqual([
        'a one first',
        'a one first',
        'a one second',
        'a one second',
      ]);
      expect(r.tests['a.spec.ts > a one first']?.status).toBe('failed');
      expect(summary(r)).toEqual([`2 ran, 2 ${SUMMARY_WORDS}`]);
      expect(readdirSync(join(storeDir(dir), 'run'))).toEqual([]);
    });

    it('runs every file that loads a module whose top-level statement changed', async () => {
      const dir = project({ 'lib.ts': LIB, 'a.spec.ts': A, 'b.spec.ts': B });
      await go(dir);
      edit(dir, 'lib.ts', "'load lib", "'load lib edited");
      const r = await both(dir);
      expect(r.loaded).toEqual(['a', 'b', 'lib edited']);
      expect(r.ran).toEqual(['a one first', 'a one second', 'a two', 'b top']);
    });

    it('runs a test that was added, and loads the file for one that was removed', async () => {
      const dir = project({ 'lib.ts': LIB, 'a.spec.ts': A, 'b.spec.ts': B });
      await go(dir);
      edit(
        dir,
        'a.spec.ts',
        t('a two', 'expect(two()).toBe(2);'),
        `${t('a two', 'expect(two()).toBe(2);')}\n${t('a three', 'expect(two()).toBe(3);')}`,
      );
      const added = await both(dir);
      expect(added.ran).toEqual(['a three', 'a three']);
      edit(
        dir,
        'a.spec.ts',
        t('a one second', 'expect(one() + 1).toBe(2);'),
        '',
      );
      const removed = await both(dir);
      expect(removed.loaded).toEqual(['a', 'lib']);
      expect(removed.ran).toEqual([]);
    });

    it('follows a row removed from an each and a registration renamed', async () => {
      const each = spec(
        'c',
        "it.each([1, 2, 3])('row %i', (n) => { log(`ran row ${n}`); expect(n).toBeLessThan(4); });\n" +
          t('c other'),
      );
      const dir = project({ 'c.spec.ts': each });
      await go(dir);
      edit(dir, 'c.spec.ts', '[1, 2, 3]', '[1, 2]');
      await both(dir);
      edit(dir, 'c.spec.ts', "'c other'", "'c renamed'");
      const renamed = await both(dir);
      expect(renamed.ran).toEqual(['c other']);
      expect(await both(dir)).toMatchObject({ loaded: [], ran: [] });
    });

    it('runs a failing assertion once more in a second pass, then reports it from the store', async () => {
      const dir = project({
        'f.spec.ts': spec(
          'f',
          `${t('f fails', 'expect(1).toBe(2);')}\n${t('f passes')}`,
        ),
      });
      const first = await both(dir);
      expect(first.code).toBe(1);
      expect(first.ran).toEqual(['f fails', 'f fails', 'f passes']);
      for (let i = 0; i < 2; i++) {
        const again = await both(dir);
        expect(again.ran).toEqual([]);
        expect(again.tests['f.spec.ts > f fails']?.messages[0]).toContain(
          'expected 1 to be 2',
        );
      }
    });

    it('follows it.skip and it.only added and removed', async () => {
      const dir = project({ 'lib.ts': LIB, 'a.spec.ts': A });
      await go(dir);
      for (const [from, to] of [
        ["it('a two'", "it.skip('a two'"],
        ["it.skip('a two'", "it('a two'"],
        ["it('a one second'", "it.only('a one second'"],
        ["it.only('a one second'", "it('a one second'"],
      ] as const) {
        edit(dir, 'a.spec.ts', from, to);
        await both(dir);
      }
      expect(await both(dir)).toMatchObject({ loaded: [], ran: [] });
    });

    it('reports nothing of a spec file that was deleted', async () => {
      const dir = project({ 'lib.ts': LIB, 'a.spec.ts': A, 'b.spec.ts': B });
      await go(dir);
      rmSync(join(dir, 'b.spec.ts'));
      const r = await both(dir);
      expect(Object.keys(r.tests).some((k) => k.startsWith('b.spec.ts'))).toBe(
        false,
      );
    });

    it('applies -t to a dropped file and keeps no entry for a file the filter left a test out of', async () => {
      const dir = project({ 'lib.ts': LIB, 'a.spec.ts': A, 'b.spec.ts': B });
      const test = { testNamePattern: 'one|two' };
      const filtered = await both(dir, { test });
      expect(filtered.ran).toEqual(['a one first', 'a one second', 'a two']);
      expect(entries(dir)).toHaveLength(1);
      const dropped = await both(dir, { test });
      expect(dropped.loaded).toEqual(['b', 'lib']);
      expect(dropped.ran).toEqual([]);
      expect(entries(dir)).toHaveLength(1);
    });

    it('runs and reports only the files a file filter names', async () => {
      const dir = project({ 'lib.ts': LIB, 'a.spec.ts': A, 'b.spec.ts': B });
      await go(dir);
      edit(dir, 'lib.ts', 'return 2;', 'return 3;');
      const r = await both(dir, { filters: ['b.spec'] });
      expect(Object.keys(r.tests)).toEqual([
        'b.spec.ts (file)',
        'b.spec.ts > b top',
      ]);
      expect(r.loaded).toEqual([]);
    });

    it('keeps one entry per project for a spec file two projects hold', async () => {
      const projects = [
        { extends: true, test: { name: 'p1' } },
        { extends: true, test: { name: 'p2' } },
      ];
      const dir = project({ 'lib.ts': LIB, 'a.spec.ts': A });
      await both(dir, { test: { projects } });
      expect(entries(dir)).toHaveLength(2);
      expect(await both(dir, { test: { projects } })).toMatchObject({
        loaded: [],
        ran: [],
      });
      edit(dir, 'lib.ts', 'return 1;', 'return 5;');
      const r = await both(dir, { test: { projects } });
      expect(r.ran).toEqual([
        ...Array<string>(4).fill('a one first'),
        ...Array<string>(4).fill('a one second'),
      ]);
    });

    it('runs a file whose beforeAll throws every time, and keeps the others', async () => {
      const dir = project({
        'lib.ts': LIB,
        'b.spec.ts': B,
        'h.spec.ts': spec(
          'h',
          `beforeAll(() => { throw new Error('setup broke'); });\n${t('h never')}`,
        ),
      });
      expect((await both(dir)).code).toBe(1);
      expect(
        new Store(storeDir(dir)).entry('', 'h.spec.ts')?.record.uncacheable,
      ).toBe(true);
      const again = await both(dir);
      expect(again.loaded).toEqual(['h']);
      expect(again.tests['h.spec.ts (file)']?.status).toBe('failed');
    });

    it('keeps no entry at all from a run with an unhandled rejection', async () => {
      const dir = project({
        'lib.ts': LIB,
        'b.spec.ts': B,
        'u.spec.ts': spec(
          'u',
          t('u passes', "void Promise.reject(new Error('loose'));"),
        ),
      });
      expect((await both(dir)).code).toBe(1);
      expect(entries(dir)).toEqual([]);
      expect((await both(dir)).loaded).toEqual(['b', 'lib', 'u']);
    });

    it('keeps no entry when a worker carries modules over (isolate false), and still drops nothing wrongly', async () => {
      const dir = project({ 'lib.ts': LIB, 'a.spec.ts': A, 'b.spec.ts': B });
      const test = { isolate: false, maxWorkers: 1 };
      await both(dir, { test });
      expect(entries(dir)).toEqual([]);
      expect((await both(dir, { test })).loaded).toEqual(['a', 'b', 'lib']);
    });

    it('runs a changed file in full in the threads pool and drops an unchanged one', async () => {
      const dir = project({ 'lib.ts': LIB, 'a.spec.ts': A, 'b.spec.ts': B });
      const test = { pool: 'threads' as const };
      await go(dir, { test });
      edit(dir, 'lib.ts', 'return 1;', 'return 5;');
      const r = await both(dir, { test });
      expect(r.loaded).toEqual(['a', 'lib']);
      expect(r.ran).toEqual([
        'a one first',
        'a one first',
        'a one second',
        'a one second',
        'a two',
      ]);
    });

    it('reports right in two processes started together on one store, while both read and write it', async () => {
      const dir = project({
        'lib.ts': LIB,
        'a.spec.ts': A,
        'b.spec.ts': B,
        'vitest.config.mjs': `import { alibi } from ${JSON.stringify(PLUGIN)};\nexport default { plugins: [alibi()], cacheDir: process.env.CACHE, test: { include: ['**/*.spec.ts'], fsModuleCache: false, maxWorkers: 2 } };\n`,
      });
      const cli = (n: number) =>
        new Promise<{ code: number | null; out: string }>((done) => {
          const child = spawn(
            'perl',
            [
              '-e',
              'alarm shift; exec @ARGV',
              '90',
              join(dir, 'node_modules/.bin/vitest'),
              'run',
              '--reporter=json',
              `--outputFile=.c${n}.json`,
            ],
            {
              cwd: dir,
              env: {
                ...process.env,
                LOADS: join(dir, `.c${n}.txt`),
                CACHE: join(dir, `.vc${n}`),
              },
            },
          );
          let out = '';
          child.stdout.on('data', (d) => (out += String(d)));
          child.stderr.on('data', (d) => (out += String(d)));
          child.on('close', (code) => done({ code, out }));
        });
      await cli(0);
      edit(dir, 'lib.ts', 'return 1;', 'return 5;');
      const [one, two] = await Promise.all([cli(1), cli(2)]);
      const plain = await go(dir, { plugin: false });
      for (const [n, c] of [
        [1, one],
        [2, two],
      ] as const) {
        const got = read(
          dir,
          join(dir, `.c${n}.json`),
          join(dir, `.c${n}.txt`),
        );
        expect(
          {
            code: c.code === 0 ? undefined : c.code,
            totals: got.totals,
            tests: got.tests,
          },
          c.out,
        ).toEqual(view(plain));
        expect(got.ran).toEqual([
          'a one first',
          'a one first',
          'a one second',
          'a one second',
        ]);
      }
      await cli(3);
      const after = read(dir, join(dir, '.c3.json'), join(dir, '.c3.txt'));
      expect(after.tests).toEqual(view(plain).tests);
      expect(after.ran).toEqual([]);
    });

    it('keeps the summaries of files that did not change, and builds the same tree from them', async () => {
      const dir = project({ 'lib.ts': LIB, 'a.spec.ts': A, 'b.spec.ts': B });
      await go(dir);
      const summaries = readdirSync(join(storeDir(dir), 'summaries'));
      expect(summaries).toHaveLength(3);
      edit(dir, 'lib.ts', 'return 1;', 'return 5;');
      const second = await go(dir);
      const state = Session.of(second.vitest).states.get('')!;
      const kept = new Store(storeDir(dir));
      let made = 0;
      const fresh = projectTree(state.project, relativeOnly);
      const again = projectTree(
        state.project,
        relativeOnly,
        {
          get: (h) => kept.summary(h),
          keep: () => void made++,
        },
        VERSION,
      );
      expect(made).toBe(0);
      expect(again.projectKey()).toBe(fresh.projectKey());
      expect(state.tree().p.files).toEqual(fresh.p.files);
      const now = readdirSync(join(storeDir(dir), 'summaries'));
      expect(now.filter((n) => summaries.includes(n))).toHaveLength(2);
      expect(now).toHaveLength(3);
    });
  },
);

/** A test that logs when its body runs and prints its name: a print of a dropped run would show. */
const tp = (name: string, check = 'expect(1).toBe(1);') =>
  `it('${name}', () => { log('ran ${name}'); console.log('printed ${name}'); ${check} });`;

const STATE =
  'export let x = 0;\nexport function setX(v: number) { x = v; }\nexport function getX() { return x; }\n';

/** No test node of a stored tree carries the tool's mark. */
function unmarked(node: StoredTask): boolean {
  return (node.tasks ?? []).every((t) =>
    t.type === 'suite'
      ? unmarked(t)
      : (t['meta'] as Record<string, unknown> | undefined)?.['alibi'] ===
        undefined,
  );
}

/**
 * The run in part trips `guard`; a full run of the file replaces its report: the default, json and junit
 * reporters read as a plain run of the same files; the entry is the full run's; the next run loads no file.
 */
/** What the next run with nothing changed does with the file: drops it, or runs it in full again. */
type After = 'cached' | 'uncacheable' | 'full';

async function replaced(
  dir: string,
  file: string,
  guard: string,
  o: Go = {},
  after: After = 'cached',
) {
  const reusable = after !== 'uncacheable';
  const tool = await go(dir, o);
  const plain = await go(dir, { ...o, plugin: false });
  expect(fullView(tool)).toEqual(fullView(plain));
  expect(tool.out).not.toContain('a guard tripped');
  const s = Session.of(tool.vitest);
  expect(s.replaced.map((r) => [r.key, r.guard])).toEqual([[file, guard]]);
  const entry = new Store(storeDir(dir)).entry('', file);
  expect(entry?.record.uncacheable).toBe(!reusable);
  const tree = entry?.tree as StoredTask | null | undefined;
  expect(reusable ? tree && unmarked(tree) : tree).toBe(reusable ? true : null);
  for (const [id, t] of Object.entries(entry?.record.tests ?? {})) {
    expect(t.skipped || t.last !== undefined, id).toBe(true);
    expect(entry?.tasks[id], id).toBeDefined();
  }
  const next = await both(dir, o);
  if (after === 'cached') expect(next.loaded).toEqual([]);
  else expect(next.loaded).toContain(file.replace('.spec.ts', ''));
  expect(Session.of(next.vitest).replaced).toEqual([]);
  return { tool, plain };
}

describe(
  'a run in part whose guard trips is replaced by a full run',
  { timeout: 120_000 },
  () => {
    it('group: a new test writes a binding an old test reads', async () => {
      const reads = tp('g reads', 'expect(getX()).toBe(0);');
      const dir = project({
        'state.ts': STATE,
        'g.spec.ts': spec(
          'g',
          `import { getX, setX } from './state';\n${reads}\n${tp('g other')}`,
        ),
      });
      await go(dir);
      edit(dir, 'g.spec.ts', reads, `${tp('g writes', 'setX(0);')}\n${reads}`);
      const { tool } = await replaced(dir, 'g.spec.ts', 'group');
      expect(tool.ran).toEqual(['g other', 'g reads', 'g writes', 'g writes']);
    });

    const ONE = 'export function one() { return 1; }\n';
    const on = (name: string) => ({ env: { [name]: '1' } });

    it('lost: a recorded test is not collected, and nothing explains it', async () => {
      const dir = project({
        'lib.ts': ONE,
        'l.spec.ts': spec(
          'l',
          `import { one } from './lib';\n${tp('l one', 'expect(one()).toBe(1);')}\nif (!process.env['ALIBI_T_LOST']) ${tp('l maybe')}`,
        ),
      });
      await go(dir);
      edit(dir, 'lib.ts', 'return 1;', 'return 1 + 0;');
      await replaced(dir, 'l.spec.ts', 'lost', on('ALIBI_T_LOST'));
    });

    it('grew: a helper starts calling a function at load', async () => {
      const dir = project({
        'lib.ts': `${ONE}export function extra() { return 2; }\nexport function helper() { if (process.env['ALIBI_T_GROW']) extra(); }\n`,
        'w.spec.ts': spec(
          'w',
          `import { helper, one } from './lib';\nhelper();\n${tp('w one', 'expect(one()).toBe(1);')}\n${tp('w other')}`,
        ),
      });
      await go(dir);
      edit(dir, 'lib.ts', 'return 1;', 'return 1 + 0;');
      await replaced(dir, 'w.spec.ts', 'grew', on('ALIBI_T_GROW'));
    });

    it('a suite left with no test: vitest raises an error for it, and the error guard trips', async () => {
      const dir = project({
        'lib.ts': `${ONE}export function rows() { return process.env['ALIBI_T_BARE'] ? [] : [1, 2]; }\n`,
        'b.spec.ts': spec(
          'b',
          `import { one, rows } from './lib';\ndescribe('s', () => { it.each(rows())('s row %i', (n) => { log('ran s row ' + n); expect(one()).toBe(1); }); });\n${tp('b other')}`,
        ),
      });
      await go(dir);
      edit(dir, 'lib.ts', 'return 1;', 'return 1 + 0;');
      await replaced(
        dir,
        'b.spec.ts',
        'error',
        on('ALIBI_T_BARE'),
        'uncacheable',
      );
    });

    it('hook appeared: a helper registers a suite, with its hook phases, that the record does not hold', async () => {
      const dir = project({
        'lib.ts': `import { describe, it } from 'vitest';\n${ONE}export function group(name: string) { describe(name, () => { it(name + ' row', () => {}); }); }\n`,
        'h.spec.ts': spec(
          'h',
          `import { group, one } from './lib';\ngroup('s');\nif (process.env['ALIBI_T_HOOK']) group('t');\n${tp('h one', 'expect(one()).toBe(1);')}\n${tp('h other')}`,
        ),
      });
      await go(dir);
      edit(dir, 'lib.ts', 'return 1;', 'return 1 + 0;');
      await replaced(dir, 'h.spec.ts', 'hook appeared', on('ALIBI_T_HOOK'));
    });

    it('hook vanished: a suite whose beforeAll ran has no test left to run', async () => {
      const dir = project({
        'lib.ts': ONE,
        'v.spec.ts': spec(
          'v',
          `import { one } from './lib';\ndescribe('s', () => { beforeAll(() => {}); it.skipIf(process.env['ALIBI_T_VANISH'])('s one', () => { log('ran s one'); }); });\n${tp('v one', 'expect(one()).toBe(1);')}`,
        ),
      });
      await go(dir);
      edit(dir, 'lib.ts', 'return 1;', 'return 1 + 0;');
      await replaced(dir, 'v.spec.ts', 'hook vanished', on('ALIBI_T_VANISH'));
    });

    it('whole file: a test starts writing a binding a hook reads', async () => {
      const dir = project({
        'lib.ts': ONE,
        'state.ts': STATE,
        'f.spec.ts': spec(
          'f',
          `import { one } from './lib';\nimport { getX, setX } from './state';\nbeforeAll(() => { getX(); });\nit('f writer', () => { log('ran f writer'); expect(one()).toBe(1); if (process.env['ALIBI_T_WHOLE']) setX(0); });\n${tp('f other')}`,
        ),
      });
      await go(dir);
      edit(dir, 'lib.ts', 'return 1;', 'return 1 + 0;');
      await replaced(dir, 'f.spec.ts', 'whole file', on('ALIBI_T_WHOLE'));
    });

    it('lost dependency: the file starts importing at load what the tool cannot name', async () => {
      const dir = project({
        'lib.ts': ONE,
        'other.ts': 'export const other = 1;\n',
        'd.spec.ts': spec(
          'd',
          `import { one } from './lib';\nif (process.env['ALIBI_T_DEP']) await import(['.', 'other'].join('/'));\n${tp('d one', 'expect(one()).toBe(1);')}\n${tp('d other')}`,
        ),
      });
      await go(dir);
      edit(dir, 'lib.ts', 'return 1;', 'return 1 + 0;');
      await replaced(
        dir,
        'd.spec.ts',
        'lost dependency',
        on('ALIBI_T_DEP'),
        'full',
      );
    });
  },
);

/** A spec file whose old test reads `x`, with a module of its own that holds `x`. */
const grouped = (n: string, reads = 'expect(getX()).toBe(0);'): Files => ({
  [`${n}state.ts`]: STATE,
  [`${n}.spec.ts`]: spec(
    n,
    `import { getX, setX } from './${n}state';\n${tp(`${n} reads`, reads)}\n${tp(`${n} other`)}`,
  ),
});

/** A new test before the old reader, writing what it reads: the group guard trips after the run in part. */
const addWriter = (dir: string, n: string, write = 'setX(0);') =>
  edit(
    dir,
    `${n}.spec.ts`,
    `it('${n} reads'`,
    `${tp(`${n} writes`, write)}\nit('${n} reads'`,
  );

const SLOW = spec(
  'slow',
  [1, 2, 3]
    .map(
      (i) =>
        `it('slow ${i}', async () => { log('ran slow ${i}'); await new Promise((r) => setTimeout(r, 300)); });`,
    )
    .join('\n'),
);

describe('where the full run is measured', { timeout: 120_000 }, () => {
  it('two files replaced in one run, while a third file is still running', async () => {
    const dir = project({ ...grouped('g'), ...grouped('k') });
    const test = { maxWorkers: 3 };
    await go(dir, { test });
    addWriter(dir, 'g');
    addWriter(dir, 'k');
    write(dir, { 'slow.spec.ts': SLOW });
    const tool = await go(dir, { test });
    const plain = await go(dir, { test, plugin: false });
    expect(fullView(tool)).toEqual(fullView(plain));
    const s = Session.of(tool.vitest);
    expect(s.replaced.map((r) => [r.key, r.guard]).sort()).toEqual([
      ['g.spec.ts', 'group'],
      ['k.spec.ts', 'group'],
    ]);
    expect(tool.ran.filter((r) => r.startsWith('slow'))).toEqual([
      'slow 1',
      'slow 2',
      'slow 3',
    ]);
    const at = (line: string, n = 0) =>
      tool.sequence.findIndex(
        (l, i) =>
          l === line &&
          tool.sequence.slice(0, i).filter((x) => x === line).length === n,
      );
    const fullRun = Math.min(at('ran g writes', 1), at('ran k writes', 1));
    expect(fullRun).toBeGreaterThan(at('ran slow 1'));
    expect(fullRun).toBeLessThan(at('ran slow 3'));
    expect((await both(dir, { test })).loaded).toEqual([]);
  });

  it('a run in part that fails where the full run passes: exit code 0, no trace of the failure', async () => {
    const dir = project({
      'state.ts': STATE,
      'g.spec.ts': spec(
        'g',
        `import { getX, setX } from './state';\n${tp('g writes', 'setX(1);')}\n${tp('g other')}`,
      ),
    });
    await go(dir);
    edit(
      dir,
      'g.spec.ts',
      tp('g other'),
      `${tp('g reads', 'expect(getX()).toBe(1);')}\n${tp('g other')}`,
    );
    const tool = await go(dir);
    const plain = await go(dir, { plugin: false });
    expect(fullView(tool)).toEqual(fullView(plain));
    expect(tool.code).toBeUndefined();
    expect(tool.out).not.toContain('FAIL');
    expect(tool.out).not.toContain('expected 0 to be 1');
    expect(Session.of(tool.vitest).replaced.map((r) => r.guard)).toEqual([
      'group',
    ]);
  });

  it('a full run that fails: exit code 1 and its failure, as a plain run', async () => {
    const dir = project(grouped('g'));
    await go(dir);
    addWriter(dir, 'g', 'setX(5);');
    const tool = await go(dir);
    const plain = await go(dir, { plugin: false });
    expect(fullView(tool)).toEqual(fullView(plain));
    expect(tool.code).toBe(1);
    expect(tool.tests['g.spec.ts > g reads']?.messages[0]).toContain(
      'expected 5 to be +0',
    );
    expect(Session.of(tool.vitest).replaced.map((r) => r.guard)).toEqual([
      'group',
    ]);
  });

  it('global setup runs again in the second instance', async () => {
    const files = {
      ...grouped('g'),
      'gs.ts':
        "import { appendFileSync } from 'node:fs';\nexport default function () { appendFileSync(new URL('./gs.log', import.meta.url), 'setup\\n'); }\n",
    };
    const dir = project(files);
    const test = { globalSetup: ['./gs.ts'] };
    await go(dir, { test });
    addWriter(dir, 'g');
    const count = () =>
      readFileSync(join(dir, 'gs.log'), 'utf8').split('\n').filter(Boolean)
        .length;
    const before = count();
    const tool = await go(dir, { test });
    const during = count() - before;
    const plain = await go(dir, { test, plugin: false });
    expect(fullView(tool)).toEqual(fullView(plain));
    expect([during, count() - before - during]).toEqual([2, 1]);
  });

  it('one worker', async () => {
    const dir = project({
      ...grouped('g'),
      'b.spec.ts': spec('b', t('b one')),
    });
    const test = { maxWorkers: 1 };
    await go(dir, { test });
    addWriter(dir, 'g');
    await replaced(dir, 'g.spec.ts', 'group', { test });
  });
  const stored = (dir: string) =>
    entries(dir).map((e) =>
      readFileSync(join(storeDir(dir), 'records', e), 'utf8'),
    );

  /** Cancels the run when a test of that name reports its result. */
  const canceller = (name: string): Plugin => ({
    name: 'canceller',
    enforce: 'pre',
    configureVitest({ vitest }) {
      vitest.config.reporters.push({
        onTestCaseResult(test) {
          if (test.name === name)
            void vitest.cancelCurrentRun('keyboard-input');
        },
      });
    },
  });

  const TICK = spec(
    'c',
    "it('c tick', async () => { await new Promise((r) => setTimeout(r, 300)); });",
  );

  it('bail: a file with something to run runs in full, nothing is held, and the report reads as a plain run', async () => {
    const dir = project(grouped('g'));
    const test = { bail: 1, maxWorkers: 1 };
    await go(dir, { test });
    edit(
      dir,
      'g.spec.ts',
      "it('g other'",
      `${tp('g fails', 'expect(1).toBe(2);')}\nit('g other'`,
    );
    const tool = await go(dir, { test });
    const plain = await go(dir, { test, plugin: false });
    expect(fullView(tool)).toEqual(fullView(plain));
    expect(tool.ran).toEqual(['g fails', 'g reads']);
    expect(Session.of(tool.vitest).replaced).toEqual([]);
  });

  it('a run cancelled while a held file runs in part: its report goes out as it ran, nothing is kept for it', async () => {
    const dir = project(grouped('g'));
    await go(dir);
    const before = stored(dir);
    addWriter(
      dir,
      'g',
      'setX(0); await new Promise((r) => setTimeout(r, 1500));',
    );
    edit(
      dir,
      'g.spec.ts',
      "it('g writes', () =>",
      "it('g writes', async () =>",
    );
    write(dir, { 'c.spec.ts': TICK });
    const tool = await go(dir, { before: [canceller('c tick')] });
    const kept = stored(dir);
    const plain = await go(dir, {
      before: [canceller('c tick')],
      plugin: false,
    });
    expect(fullView(tool)).toEqual(fullView(plain));
    expect(tool.code).toBe(1);
    expect(tool.tests['g.spec.ts > g reads']?.status).toBe('skipped');
    expect(Session.of(tool.vitest).replaced).toEqual([]);
    expect(kept).toEqual(before);
  });

  it('a run cancelled while the full run of a file runs: that run is cancelled too, nothing is kept for the file', async () => {
    const waits = spec(
      'c',
      "import { readFileSync } from 'node:fs';\nit('c tick', async () => { const every = 10; while (process.env['ALIBI_T_HANG'] && !readFileSync(process.env['LOADS']!, 'utf8').includes('ran g other')) await new Promise((r) => setTimeout(r, every)); }, 60_000);",
    );
    const dir = project({ ...grouped('g'), 'c.spec.ts': waits });
    edit(
      dir,
      'g.spec.ts',
      tp('g other'),
      "it('g other', async () => { log('ran g other'); console.log('printed g other'); if (process.env['ALIBI_T_HANG']) await new Promise((r) => setTimeout(r, 60_000)); }, 120_000);",
    );
    await go(dir);
    const before = new Store(storeDir(dir)).entry('', 'g.spec.ts');
    addWriter(dir, 'g');
    edit(dir, 'c.spec.ts', 'every = 10', 'every = 11');
    const o = { before: [canceller('c tick')], env: { ALIBI_T_HANG: '1' } };
    const tool = await go(dir, o);
    const after = new Store(storeDir(dir)).entry('', 'g.spec.ts');
    const plain = await go(dir, { ...o, plugin: false });
    expect(fullView(tool)).toEqual(fullView(plain));
    expect(tool.code).toBe(1);
    expect(tool.ran).toEqual(['g other', 'g reads', 'g writes', 'g writes']);
    expect(tool.tests['g.spec.ts > g other']?.status).toBe('skipped');
    expect(Session.of(tool.vitest).replaced.map((r) => r.guard)).toEqual([
      'group',
    ]);
    expect(after).toEqual(before);
  });

  it('a run cancelled after a file ran in part and before its full run started: the file reads as a cancelled file, nothing is kept for it', async () => {
    let first: Vitest | undefined;
    const whileMade: Plugin = {
      name: 'cancel-while-made',
      enforce: 'pre',
      configureVitest({ vitest }) {
        if (process.env['ALIBI_T_EARLY'] === undefined) return;
        first ??= vitest;
        if (vitest !== first) void first.cancelCurrentRun('keyboard-input');
      },
    };
    class CancelsAtSort {
      constructor(private readonly vitest: Vitest) {}
      async shard<T>(files: T[]) {
        return files;
      }
      async sort<T>(files: T[]) {
        void this.vitest.cancelCurrentRun('keyboard-input');
        return files;
      }
    }
    const dir = project(grouped('g'));
    await go(dir);
    const before = new Store(storeDir(dir)).entry('', 'g.spec.ts');
    addWriter(dir, 'g');
    const tool = await go(dir, {
      before: [whileMade],
      env: { ALIBI_T_EARLY: '1' },
    });
    const after = new Store(storeDir(dir)).entry('', 'g.spec.ts');
    const plain = await go(dir, {
      plugin: false,
      test: { sequence: { sequencer: CancelsAtSort as never } },
    });
    expect(fullView(tool)).toEqual(fullView(plain));
    expect(tool.code).toBe(1);
    expect(tool.tests).toEqual({
      'g.spec.ts (file)': { status: 'failed', messages: [] },
    });
    expect(tool.ran).toEqual(['g writes']);
    expect(Session.of(tool.vitest).replaced).toEqual([]);
    expect(after).toEqual(before);
  });

  /** Logs what a custom reporter reads of `meta`: each test at its result, every test and module at the end. */
  const metaReader = (logFile: string): Plugin => ({
    name: 'meta-reader',
    enforce: 'pre',
    configureVitest({ vitest }) {
      const say = (s: string) => appendFileSync(logFile, `${s}\n`);
      vitest.config.reporters.push({
        onTestCaseResult: (t) =>
          say(`result ${t.name} ${JSON.stringify(t.meta())}`),
        onTestModuleEnd: (m) =>
          say(
            `module ${m.moduleId.split('/').pop()} ${JSON.stringify(m.meta())}`,
          ),
        onTestRunEnd: (modules) => {
          for (const m of modules) {
            say(
              `end ${m.moduleId.split('/').pop()} ${JSON.stringify(m.meta())}`,
            );
            for (const t of m.children.allTests())
              say(`end ${t.name} ${JSON.stringify(t.meta())}`);
          }
        },
      });
      vitest.config.reporters.push({
        onTestCaseResult: (t) =>
          say(`only ${t.name} ${JSON.stringify(t.meta())}`),
      });
    },
  });

  it("no reporter reads the recorder's data: meta reads as a plain run's, but the mark of a test not run", async () => {
    const dir = project({ ...grouped('g'), 'lib.ts': LIB, 'a.spec.ts': A });
    const read = (n: number) =>
      readFileSync(join(dir, `meta${n}.txt`), 'utf8')
        .split('\n')
        .filter(Boolean)
        .sort();
    const first = await go(dir, {
      before: [metaReader(join(dir, 'meta1.txt'))],
    });
    const plain = await go(dir, {
      before: [metaReader(join(dir, 'meta2.txt'))],
      plugin: false,
    });
    expect(read(1)).toEqual(read(2));
    expect(first.metas).toEqual(plain.metas);
    expect(Object.values(first.metas).every((m) => m === '{}')).toBe(true);
    edit(dir, 'lib.ts', 'return 1;', 'return 5;');
    addWriter(dir, 'g');
    const part = await go(dir, {
      before: [metaReader(join(dir, 'meta3.txt'))],
    });
    const again = await go(dir, {
      before: [metaReader(join(dir, 'meta4.txt'))],
      plugin: false,
    });
    const cached = '{"alibi":{"cached":true}}';
    expect(
      Object.entries(part.metas)
        .filter(([, m]) => m === cached)
        .map(([k]) => k),
    ).toEqual(['a.spec.ts > a two']);
    expect(read(3).filter((l) => !l.endsWith(cached))).toEqual(
      read(4).filter(
        (l) =>
          !l.startsWith('result a two') &&
          !l.startsWith('end a two') &&
          !l.startsWith('only a two'),
      ),
    );
    expect(Object.values(again.metas).every((m) => m === '{}')).toBe(true);
  });

  /** Logs every task pack a reporter's `onTaskUpdate` gets: the task's name, its state, its `meta`. */
  const packReader = (logFile: string): Plugin => ({
    name: 'pack-reader',
    enforce: 'pre',
    configureVitest({ vitest }) {
      const say = (s: string) => appendFileSync(logFile, `${s}\n`);
      vitest.config.reporters.push({
        onTaskUpdate: (
          packs: [string, { state?: string } | undefined, unknown][],
        ) => {
          for (const [id, result, meta] of packs)
            say(
              `${vitest.state.idMap.get(id)?.name}|${result?.state ?? '-'}|${JSON.stringify(meta ?? {})}`,
            );
        },
      } as Reporter);
    },
  });

  it("a reporter's onTaskUpdate of a file that ran again in full reads only the full run, with no recorder data", async () => {
    const dir = project({
      'state.ts': STATE,
      'g.spec.ts': spec(
        'g',
        `import { getX, setX } from './state';\n${tp('g writes', 'setX(1);')}\n${tp('g other')}`,
      ),
    });
    const packs = (n: number) =>
      readFileSync(join(dir, `packs${n}.txt`), 'utf8')
        .split('\n')
        .filter(Boolean);
    await go(dir, { before: [packReader(join(dir, 'packs1.txt'))] });
    edit(
      dir,
      'g.spec.ts',
      tp('g other'),
      `it('g reads', async () => { log('ran g reads'); await new Promise((r) => setTimeout(r, 300)); expect(getX()).toBe(1); });\n${tp('g other')}`,
    );
    const tool = await go(dir, {
      before: [packReader(join(dir, 'packs2.txt'))],
    });
    await go(dir, {
      before: [packReader(join(dir, 'packs3.txt'))],
      plugin: false,
    });
    expect(Session.of(tool.vitest).replaced.map((r) => r.guard)).toEqual([
      'group',
    ]);
    const last = (lines: string[]) =>
      Object.fromEntries(
        lines.map((l) => l.split('|')).map(([name, state]) => [name, state]),
      );
    expect(packs(2).filter((l) => !l.endsWith('|{}'))).toEqual([]);
    expect(packs(2).filter((l) => l.split('|')[1] === 'fail')).toEqual([]);
    expect(last(packs(2))).toEqual(last(packs(3)));
    expect(packs(1).filter((l) => !l.endsWith('|{}'))).toEqual([]);
  });

  it('a reporter event the tool does not know passes as it comes, and the tool says so once, when it holds a file', async () => {
    const dir = project(grouped('g'));
    const odd: Plugin = {
      name: 'odd',
      enforce: 'pre',
      configureVitest({ vitest }) {
        vitest.config.reporters.push(
          { onSomethingNew() {} } as Reporter,
          { onSomethingNew() {} } as Reporter,
        );
      },
    };
    const first = await go(dir, { before: [odd] });
    expect(first.out.split('\n').filter((l) => l.startsWith('alibi'))).toEqual(
      [],
    );
    addWriter(dir, 'g');
    const r = await go(dir, { before: [odd] });
    expect(r.out.split('\n').filter((l) => l.startsWith('alibi'))).toEqual([
      WORDS.unknownEvent('onSomethingNew'),
    ]);
  });

  /** `vitest run` in `dir` with the json reporter, under a time limit: what it printed, and its exit code. */
  const cli = (dir: string, n: number) =>
    new Promise<{ code: number | null; out: string }>((done) => {
      const child = spawn(
        'perl',
        [
          '-e',
          'alarm shift; exec @ARGV',
          '40',
          join(dir, 'node_modules/.bin/vitest'),
          'run',
          '--reporter=json',
          `--outputFile=.c${n}.json`,
        ],
        {
          cwd: dir,
          env: {
            ...process.env,
            LOADS: join(dir, `.c${n}.txt`),
            CACHE: join(dir, `.vc${n}`),
          },
        },
      );
      let out = '';
      child.stdout.on('data', (d) => (out += String(d)));
      child.stderr.on('data', (d) => (out += String(d)));
      child.on('close', (code) => done({ code, out }));
    });

  /** A config file that prints from its own top level, from a plugin hook, and through vite's and vitest's loggers. */
  const noisy = (more = '') =>
    [
      `import { alibi } from ${JSON.stringify(PLUGIN)};`,
      more,
      "console.log('said at the top of the config');",
      "const noisy = { name: 'noisy', config() { console.log('said by a config hook'); }, configResolved(c) { c.logger.warn('said through vite'); }, configureVitest({ vitest }) { vitest.logger.log('said through vitest'); } };",
      "export default { plugins: [alibi(), noisy], cacheDir: process.env.CACHE, test: { include: ['**/*.spec.ts'], fsModuleCache: false, maxWorkers: 2 } };",
      '',
    ].join('\n');

  const lines = (out: string, text: string) =>
    out.split('\n').filter((l) => l.includes(text)).length;

  it("through the command line: the second instance's own loggers print nothing; what the config file prints itself is printed again", async () => {
    const dir = project({ ...grouped('g'), 'vitest.config.mjs': noisy() });
    const first = await cli(dir, 1);
    addWriter(dir, 'g');
    const c = await cli(dir, 2);
    const said = (out: string) => ({
      top: lines(out, 'said at the top of the config'),
      hook: lines(out, 'said by a config hook'),
      vite: lines(out, 'said through vite'),
      vitest: lines(out, 'said through vitest'),
      loader: lines(out, 'Your Vite config uses features'),
    });
    const once = said(first.out);
    expect(once.loader).toBe(1);
    expect(said(c.out), c.out).toEqual({
      ...once,
      top: once.top + 1,
      hook: once.hook + 1,
    });
    const got = read(dir, join(dir, '.c2.json'), join(dir, '.c2.txt'));
    expect(got.ran).toEqual(['g other', 'g reads', 'g writes', 'g writes']);
  });

  it('through the command line: an error while the second instance loads the config file still reaches the user', async () => {
    const twice =
      "if (globalThis[Symbol.for('@mmstack/alibi.making')] !== undefined) throw new Error('this config loads once');";
    const dir = project({
      ...grouped('g'),
      'vitest.config.mjs': noisy(twice),
    });
    await cli(dir, 1);
    addWriter(dir, 'g');
    const c = await cli(dir, 2);
    expect(c.code).toBe(1);
    expect(lines(c.out, 'failed to load config from'), c.out).toBe(1);
    expect(
      c.out.split('\n').filter((l) => l.startsWith('alibi: g.spec.ts')),
    ).toEqual([
      expect.stringContaining(
        'a guard tripped (group: g reads), and it could not run again in full: this config loads once',
      ),
    ]);
  });

  it('through the command line, where the second instance loads the config file again', async () => {
    const config = `import { alibi } from ${JSON.stringify(PLUGIN)};\nexport default { plugins: [alibi()], cacheDir: process.env.CACHE, test: { include: ['**/*.spec.ts'], fsModuleCache: false, maxWorkers: 2 } };\n`;
    const dir = project({ ...grouped('g'), 'vitest.config.mjs': config });
    await cli(dir, 1);
    addWriter(dir, 'g');
    const c = await cli(dir, 2);
    const plain = await go(dir, { plugin: false });
    const got = read(dir, join(dir, '.c2.json'), join(dir, '.c2.txt'));
    expect(
      {
        code: c.code === 0 ? undefined : c.code,
        totals: got.totals,
        tests: got.tests,
      },
      c.out,
    ).toEqual(view(plain));
    expect(c.out).not.toContain('a guard tripped');
    expect(got.ran).toEqual(['g other', 'g reads', 'g writes', 'g writes']);
  });
  it("a guard trips and the full run raises an error outside its tests: that run is the report, its error the run's, nothing is kept", async () => {
    const dir = project(grouped('g'));
    await go(dir);
    const before = new Store(storeDir(dir)).entry('', 'g.spec.ts');
    addWriter(dir, 'g', "setX(0); void Promise.reject(new Error('loose'));");
    const tool = await go(dir);
    const plain = await go(dir, { plugin: false });
    expect(fullView(tool)).toEqual(fullView(plain));
    expect(tool.code).toBe(1);
    const said = (o: Out) =>
      o.out
        .split('\n')
        .filter((l) => /Unhandled Rejection|Error: loose/.test(l));
    expect(said(tool)).toEqual(said(plain));
    expect(said(tool).length).toBeGreaterThan(0);
    expect(tool.out).not.toContain('a guard tripped');
    expect(Session.of(tool.vitest).replaced.map((r) => r.guard)).toEqual([
      'group',
    ]);
    expect(new Store(storeDir(dir)).entry('', 'g.spec.ts')).toEqual(before);
  });
});

describe('the settings', { timeout: 120_000 }, () => {
  const files = (more: Files = {}): Files => ({
    'lib.ts': LIB,
    'a.spec.ts': A,
    'b.spec.ts': B,
    ...more,
  });
  const ALL = ['a one first', 'a one second', 'a two', 'b top'];
  const lines = (o: Out) =>
    o.out.split('\n').filter((l) => l.startsWith('alibi'));

  /** The run fails before any test with the error's own text. */
  const fails = async (dir: string, text: string) => {
    const got = await go(dir).then(
      (o) => o.out,
      (e: unknown) => (e instanceof Error ? e.message : String(e)),
    );
    expect(got).toContain(text);
    expect(readFileSync(join(dir, '.loads.txt'), 'utf8')).toBe('');
  };

  it('alwaysRun in the root settings file: the file runs every time, the other is reported from the store', async () => {
    const dir = project(
      files({
        'alibi.config.ts': "export default { alwaysRun: ['a.spec.ts'] };\n",
      }),
    );
    expect((await both(dir)).ran).toEqual(ALL);
    for (let i = 0; i < 2; i++) {
      const r = await both(dir);
      expect(r.loaded).toEqual(['a', 'lib']);
      expect(r.ran).toEqual(['a one first', 'a one second', 'a two']);
    }
  });

  it('wholeFile in the root settings file: one changed test runs every test of its file', async () => {
    const dir = project(
      files({
        'alibi.config.ts': "export default { wholeFile: ['a.spec.ts'] };\n",
      }),
    );
    await both(dir);
    edit(dir, 'lib.ts', 'return 2;', 'return 1 + 1;');
    const r = await both(dir);
    expect(r.loaded).toEqual(['a', 'lib']);
    expect(r.ran).toEqual(['a one first', 'a one second', 'a two']);
  });

  it("a project's alwaysRun adds to the root's", async () => {
    const dir = project(
      files({
        'alibi.config.ts': "export default { alwaysRun: ['a.spec.ts'] };\n",
      }),
    );
    const o: Go = { options: { alwaysRun: ['b.spec.ts'] } };
    await both(dir, o);
    const r = await both(dir, o);
    expect(r.loaded).toEqual(['a', 'b', 'lib']);
    expect(r.ran).toEqual(ALL);
  });

  it('an unknown key fails the run before any test, naming the key', async () => {
    const dir = project(
      files({
        'alibi.config.ts': "export default { alwaysrun: ['a.spec.ts'] };\n",
      }),
    );
    await fails(dir, '"alwaysrun" is not a setting of alibi');
    const own = project(files());
    await expect(
      go(own, { options: { wholefile: [] } as Options }),
    ).rejects.toThrow(
      'the plugin options of project "" are not valid:\n  "wholefile" is not a setting of alibi',
    );
  });

  it('a settings file that throws fails the run before any test, with its error', async () => {
    const dir = project(
      files({ 'alibi.config.ts': "throw new Error('no settings today');\n" }),
    );
    await fails(dir, 'cannot be loaded: no settings today');
  });

  it('an edit of the settings file, or of a file it imports, runs everything once', async () => {
    const dir = project(
      files({
        'globs.ts': 'export const globs: string[] = [];\n',
        'alibi.config.ts':
          "import { globs } from './globs';\nexport default { wholeFile: globs };\n",
      }),
    );
    await both(dir);
    expect((await both(dir)).loaded).toEqual([]);
    for (const [path, from, to] of [
      ['alibi.config.ts', 'wholeFile: globs', 'alwaysRun: globs'],
      ['globs.ts', '[]', "['none.spec.ts']"],
    ] as const) {
      edit(dir, path, from, to);
      const r = await both(dir);
      expect(r.loaded, path).toEqual(['a', 'b', 'lib']);
      expect(r.ran).toEqual(ALL);
      expect((await both(dir)).loaded).toEqual([]);
    }
  });

  it('shadow is built: set in the root file and the plugin options, it is not said to be ignored', async () => {
    const dir = project(
      files({
        'alibi.config.ts':
          "export default { shadow: 'all', testOutput: false, cacheFailures: true };\n",
      }),
    );
    const o: Go = { options: { shadow: 'all' } };
    expect(lines(await both(dir, o))).toEqual([]);
  });
});

describe('stepping aside', { timeout: 120_000 }, () => {
  /** Every file of the store and its bytes. */
  const stored = (dir: string): Files => {
    const out: Files = {};
    const walk = (at: string) => {
      for (const d of readdirSync(at, { withFileTypes: true }))
        if (d.isDirectory()) walk(join(at, d.name));
        else out[join(at, d.name)] = readFileSync(join(at, d.name), 'utf8');
    };
    walk(storeDir(dir));
    return out;
  };

  /** With a store that would drop every file, the condition's run is a plain run, says so once, and writes nothing. */
  const condition = async (
    why: string,
    o: Go,
    files: Files = {},
    first: Go = {},
  ) => {
    const dir = project({
      'lib.ts': LIB,
      'a.spec.ts': A,
      'b.spec.ts': B,
      ...files,
    });
    await go(dir, first);
    const before = stored(dir);
    expect(entries(dir).length).toBeGreaterThan(0);
    const r = await both(dir, o);
    expect(r.out.split('\n').filter((l) => l.startsWith('alibi'))).toEqual([
      why.startsWith('alibi ') ? why : WORDS.aside(why),
    ]);
    expect(stored(dir)).toEqual(before);
    return r;
  };

  it('steps aside when snapshots are updated', () =>
    condition(WORDS.update, { test: { update: true } }));

  it('steps aside for a project that typechecks', () =>
    condition(WORDS.skipped('', WORDS.typecheck('')), {
      test: { typecheck: { enabled: true } },
    }));

  it('steps aside in watch mode', () =>
    condition(WORDS.watch, { watch: true }));

  it('steps aside for a line filter', async () => {
    const dir = project({ 'lib.ts': LIB, 'a.spec.ts': A });
    await go(dir);
    const before = stored(dir);
    const r = await both(dir, {
      filters: [`${join(dir, 'a.spec.ts')}:7`],
      test: { includeTaskLocation: true },
    });
    expect(r.ran).toEqual(['a one second']);
    expect(r.out.split('\n').filter((l) => l.startsWith('alibi'))).toEqual([
      WORDS.aside(WORDS.lines),
    ]);
    expect(stored(dir)).toEqual(before);
  });

  it('steps aside for a tag filter', () =>
    condition(
      WORDS.tags,
      { test: { tags: [{ name: 'x' }] }, cli: { tagsFilter: ['x'] } },
      {
        'c.spec.ts': spec(
          'c',
          `it('c tagged', { tags: ['x'] }, () => { log('ran c tagged'); });`,
        ),
      },
      { test: { tags: [{ name: 'x' }] } },
    ));

  const narrowing = (set: (s: TestSpecification) => void): Plugin => ({
    name: 'narrowing',
    enforce: 'pre',
    configureVitest({ vitest }) {
      const Previous = vitest.config.sequence.sequencer;
      vitest.config.sequence.sequencer = class extends Previous {
        constructor(ctx: Vitest) {
          super(ctx);
          const previous = this.sort.bind(this);
          this.sort = async (specs: TestSpecification[]) => {
            const out = await previous(specs);
            out.forEach(set);
            return out;
          };
        }
      };
    },
  });

  it('steps aside when tests are chosen by full name or by id', async () => {
    await condition(WORDS.names, {
      before: [narrowing((s) => (s.testNames = ['a two']))],
    });
    await condition(WORDS.ids, {
      before: [narrowing((s) => (s.testIds = [`${s.taskId}_0`]))],
    });
  });

  it('steps aside for a vitest that cannot report a file it does not run', () =>
    condition(WORDS.internals(INTERNALS[0]!), {
      before: [
        {
          name: 'old',
          enforce: 'pre',
          configureVitest: ({ vitest }) =>
            void Object.assign(vitest, { _reportFileTask: undefined }),
        },
      ],
    }));
});

describe('the links the kept answers depend on', () => {
  it('lists every link under a folder with its own text, a folder link not followed, node_modules and dot folders left out', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-links-')));
    for (const d of ['a/b', 'impl/x', '.hidden', 'node_modules/p'])
      mkdirSync(join(root, d), { recursive: true });
    writeFileSync(join(root, 'impl/f.ts'), '');
    symlinkSync('../impl/f.ts', join(root, 'a/f.ts'));
    symlinkSync('../../impl', join(root, 'a/b/dir'));
    symlinkSync('missing', join(root, 'a/dangling'));
    symlinkSync('../impl/f.ts', join(root, 'a/.dot'));
    symlinkSync('../impl', join(root, 'impl/x/loop'));
    symlinkSync('../impl/f.ts', join(root, '.hidden/f.ts'));
    symlinkSync('../../impl/f.ts', join(root, 'node_modules/p/f.ts'));
    expect(linksUnder(root, '')).toEqual([
      ['a/.dot', '../impl/f.ts'],
      ['a/b/dir', '../../impl'],
      ['a/dangling', 'missing'],
      ['a/f.ts', '../impl/f.ts'],
      ['impl/x/loop', '../impl'],
    ]);
    expect(linksUnder(root, 'a/b')).toEqual([['a/b/dir', '../../impl']]);
    expect(linksUnder(root, '.hidden')).toEqual([
      ['.hidden/f.ts', '../impl/f.ts'],
    ]);
    expect(linksUnder(root, 'none')).toEqual([]);
  });
});
