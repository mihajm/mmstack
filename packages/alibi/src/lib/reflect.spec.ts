import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createVitest } from 'vitest/node';
import type { TestCase, TestRunResult } from 'vitest/node';
import { alibi } from './plugin';
import { recording, type Recording } from './recording';

const MODULES = resolve(import.meta.dirname, '../../../../node_modules');

type Outcome = { rec: Recording; states: Record<string, string> };

/** A real `node_modules` of links to the worktree's entries: what a run writes stays in the project. */
function modules(dir: string) {
  mkdirSync(join(dir, 'node_modules'));
  for (const name of readdirSync(MODULES))
    if (!name.startsWith('.') || name === '.bin' || name === '.pnpm')
      symlinkSync(join(MODULES, name), join(dir, 'node_modules', name));
}

async function run(...lines: string[]): Promise<Outcome> {
  return runWith({}, ...lines);
}

async function runWith(
  files: Record<string, string>,
  ...lines: string[]
): Promise<Outcome> {
  const dir = mkdtempSync(join(tmpdir(), 'alibi-reflect-'));
  modules(dir);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  writeFileSync(
    join(dir, 'a.spec.ts'),
    [
      "import { it, expect, describe, beforeAll, beforeEach, aroundEach, onTestFinished, TestRunner } from 'vitest';",
      ...lines,
      '',
    ].join('\n'),
  );
  const plugin = alibi({ internalRecordOnly: true });
  const exitCode = process.exitCode;
  const v = await createVitest(
    { root: dir, config: false, reporters: [], watch: false },
    {
      plugins: [plugin],
      cacheDir: join(dir, '.vite'),
      logLevel: 'silent',
      test: {
        include: ['**/*.spec.ts'],
        fsModuleCache: false,
        maxWorkers: 1,
        pool: 'threads',
      },
    },
  );
  let result: TestRunResult;
  try {
    result = await v.runTestSpecifications(
      await v.globTestSpecifications(),
      true,
    );
  } finally {
    await v.close();
    process.exitCode = exitCode;
  }
  const t = plugin.tree();
  const a = plugin.arrivals.find((x) => x.key === 'a.spec.ts');
  if (t === undefined || a?.recording === undefined)
    throw new Error('no recording for a.spec.ts');
  return {
    rec: recording(t, a.key, a.recording, a.windows, a.text),
    states: Object.fromEntries(
      result.testModules.flatMap((m) =>
        [...m.children.allTests()].map((c: TestCase) => [
          c.fullName,
          c.result().state,
        ]),
      ),
    ),
  };
}

/** The reported names of the tests that reflect, in order. */
const reflecting = (rec: Recording) =>
  rec.order.flatMap((id) =>
    rec.tests[id]!.reflects === true ? [rec.tests[id]!.name] : [],
  );

describe("a test that reads the runner's own list", { timeout: 60_000 }, () => {
  it("through its task's file, in its body; the task stays what vitest hands out", async () => {
    const { rec, states } = await run(
      "it('reads', (ctx) => {",
      '  expect(ctx.task.file.tasks.length).toBe(2);',
      '  expect(TestRunner.getCurrentTest()).toBe(ctx.task);',
      "  expect(Object.keys(ctx.task.file)).toContain('tasks');",
      "  expect(Object.getOwnPropertyDescriptor(ctx.task.file, 'tasks')?.enumerable).toBe(true);",
      '});',
      "it('other', () => {});",
    );
    expect(states).toEqual({ reads: 'passed', other: 'passed' });
    expect(reflecting(rec)).toEqual(['reads']);
    expect('reflects' in rec).toBe(false);
  });

  it("through its suite, and through a sibling's suite it kept from an earlier test", async () => {
    const { rec, states } = await run(
      'let first: { suite?: { tasks: unknown[] } } | undefined;',
      "describe('s', () => {",
      "  it('keeps', (ctx) => { first = ctx.task; });",
      "  it('own', (ctx) => { expect(ctx.task.suite?.tasks.length).toBe(3); });",
      "  it('sibling', () => { expect(first?.suite?.tasks.length).toBe(3); });",
      '});',
    );
    expect(states).toEqual({
      's > keeps': 'passed',
      's > own': 'passed',
      's > sibling': 'passed',
    });
    expect(reflecting(rec)).toEqual(['s > own', 's > sibling']);
    expect('reflects' in rec).toBe(false);
  });

  it('in a beforeEach: the test it runs for reflects', async () => {
    const { rec } = await run(
      "beforeEach((ctx) => { if (ctx.task.name === 'a') void ctx.task.file.tasks.length; });",
      "it('a', () => {});",
      "it('b', () => {});",
    );
    expect(reflecting(rec)).toEqual(['a']);
    expect('reflects' in rec).toBe(false);
  });

  it('in a fixture the test uses', async () => {
    const { rec } = await run(
      'const it2 = it.extend<{ fx: number }>({',
      '  fx: async ({ task }, use) => { void task.file.tasks.length; await use(1); },',
      '});',
      "it2('uses', ({ fx }) => { expect(fx).toBe(1); });",
      "it('plain', () => {});",
    );
    expect(reflecting(rec)).toEqual(['uses']);
    expect('reflects' in rec).toBe(false);
  });

  it('in a beforeAll, through the suite it is handed second: the file reflects, no test does', async () => {
    const { rec, states } = await run(
      "describe('s', () => {",
      '  beforeAll(({}, suite) => { void suite.tasks.length; });',
      "  it('a', () => {});",
      '});',
    );
    expect(states).toEqual({ 's > a': 'passed' });
    expect(rec.reflects).toBe(true);
    expect(reflecting(rec)).toEqual([]);
  });

  it('at load, through TestRunner.getCurrentSuite: the file reflects', async () => {
    const { rec, states } = await run(
      "it('a', () => {});",
      'const seen = TestRunner.getCurrentSuite().tasks.length;',
      "it('b', () => { expect(seen).toBe(1); });",
    );
    expect(states).toEqual({ a: 'passed', b: 'passed' });
    expect(rec.reflects).toBe(true);
    expect(reflecting(rec)).toEqual([]);
  });

  it("what is not the list: the test's own name and result, the expect state, onTestFinished, a log", async () => {
    const { rec, states } = await run(
      "it('own', (ctx) => {",
      '  void ctx.task.name; void ctx.task.result; void ctx.task.mode; void ctx.task.file.id;',
      '  void expect.getState().currentTestName; console.log(Object.keys(expect.getState()).length);',
      '  onTestFinished(() => { void ctx.task.result; });',
      '});',
      "it('reads', (ctx) => { void ctx.task.file.tasks; });",
      "describe.concurrent('c', () => {",
      "  it('c1', async () => { await new Promise((r) => setTimeout(r, 5)); });",
      "  describe('nested', () => { it('c2', () => {}); });",
      '});',
    );
    expect(states).toEqual({
      own: 'passed',
      reads: 'passed',
      'c > c1': 'passed',
      'c > nested > c2': 'passed',
    });
    expect(reflecting(rec)).toEqual(['reads']);
    expect('reflects' in rec).toBe(false);
    for (const t of Object.values(rec.tests))
      if (t.name !== 'reads') expect('reflects' in t).toBe(false);
  });
});

describe(
  "a test that reads a task's id, which is its index in the file",
  { timeout: 60_000 },
  () => {
    it('its own, a sibling it kept, and a suite: each reader reflects, vitest still sees the same ids', async () => {
      const { rec, states } = await run(
        'let kept: { id: string } | undefined;',
        "describe('s', () => {",
        "  it('keeps', (ctx) => { kept = ctx.task; });",
        "  it('own', (ctx) => { expect(ctx.task.id.split('_').pop()).toBe('1'); });",
        "  it('sibling', () => { expect(kept?.id.split('_').pop()).toBe('0'); });",
        "  it('suite', (ctx) => { expect(ctx.task.suite?.id.split('_')).toHaveLength(2); });",
        "  it('current', () => { void TestRunner.getCurrentTest()?.id; });",
        "  it('file id', (ctx) => { expect(ctx.task.file.id).not.toContain('_'); });",
        "  it('none', () => {});",
        '});',
      );
      expect(Object.values(states)).toEqual(Array(7).fill('passed'));
      expect(reflecting(rec)).toEqual([
        's > own',
        's > sibling',
        's > suite',
        's > current',
      ]);
      expect('reflects' in rec).toBe(false);
    });

    it('in a beforeEach, a fixture and onTestFinished: the test they run for reflects', async () => {
      const { rec } = await run(
        'const it2 = it.extend<{ fx: string }>({',
        '  fx: async ({ task }, use) => { await use(task.id); },',
        '});',
        "beforeEach(({ task }) => { if (task.name === 'hooked') void task.id; });",
        "it('hooked', () => {});",
        "it2('fixture', ({ fx }) => { void fx; });",
        "it('finished', (ctx) => { onTestFinished(() => { void ctx.task.id; }); });",
        "it('plain', () => {});",
      );
      expect(reflecting(rec)).toEqual(['hooked', 'fixture', 'finished']);
      expect('reflects' in rec).toBe(false);
    });

    it("in a beforeAll, through the suite's id: the file reflects, no test does", async () => {
      const { rec } = await run(
        "describe('s', () => {",
        '  beforeAll(({}, suite) => { void suite.id; });',
        "  it('a', () => {});",
        '});',
      );
      expect(rec.reflects).toBe(true);
      expect(reflecting(rec)).toEqual([]);
    });
  },
);

/** A package with two matchers: one reads the id itself, one hands the value to vitest's `equals`. */
const MATCHERS = {
  'node_modules/pkgmatch/package.json':
    '{ "name": "pkgmatch", "type": "module", "main": "index.js" }\n',
  'node_modules/pkgmatch/index.js': [
    'export const matchers = {',
    "  toHavePkgId(r, end) { return { pass: String(r.id).endsWith(end), message: () => 'pkg' }; },",
    "  toPkgEqual(r, e) { return { pass: this.equals(r, e), message: () => 'pkg' }; },",
    '};',
    '',
  ].join('\n'),
};

const COPY = [
  "import { matchers } from 'pkgmatch';",
  'expect.extend(matchers);',
  "expect.extend({ toOwnEqual(r: unknown, e: unknown) { return { pass: this.equals(r, e), message: () => 'own' }; } });",
  'const copy = (t: object, key = "id") => Object.fromEntries(Object.keys(t).map((k) => [k, k === key ? "x" : (t as Record<string, unknown>)[k]]));',
  'const pos = expect.stringMatching(/_/);',
  'type M = { toHavePkgId(e: string): void; toPkgEqual(e: unknown): void; toOwnEqual(e: unknown): void };',
  'const ext = (v: unknown) => expect(v) as unknown as { not: M };',
];

describe(
  "a list or an id read by vitest's code for the test that called it",
  { timeout: 60_000 },
  () => {
    it("a list, by each matcher handed the test's file, sync or awaited: the test reflects", async () => {
      const { rec, states } = await runWith(
        MATCHERS,
        ...COPY,
        'const any = expect.any(Array);',
        "it('object', ({ task }) => { expect(task.file).toMatchObject({ tasks: any }); });",
        "it('equal', ({ task }) => { expect({ f: task.file }).not.toEqual({ f: copy(task.file, 'tasks') }); });",
        "it('strict', ({ task }) => { expect({ f: task.file }).not.toStrictEqual({ f: copy(task.file, 'tasks') }); });",
        "it('contain equal', ({ task }) => { expect([task.file]).not.toContainEqual(copy(task.file, 'tasks')); });",
        "it('property', ({ task }) => { expect(task.file).toHaveProperty('tasks'); });",
        "it('property value', ({ task }) => { expect(task.file).toHaveProperty('tasks', any); });",
        "it('asymmetric', ({ task }) => { expect(task.file).toEqual(expect.objectContaining({ tasks: any })); });",
        "it('soft', ({ task }) => { expect.soft(task.file).toMatchObject({ tasks: any }); });",
        "it('poll', async ({ task }) => { await expect.poll(() => task.file).toMatchObject({ tasks: any }); });",
        "it('pending', async ({ task }) => { await expect(new Promise((r) => setTimeout(() => r(task.file), 5))).resolves.toMatchObject({ tasks: any }); });",
        "it('own matcher', ({ task }) => { ext({ f: task.file }).not.toOwnEqual({ f: copy(task.file, 'tasks') }); });",
        "it('package equals', ({ task }) => { ext({ f: task.file }).not.toPkgEqual({ f: copy(task.file, 'tasks') }); });",
        "it('snapshot', ({ task }) => { try { expect(task).toMatchSnapshot(); } catch {} });",
        "it('inline', ({ task }) => { try { expect({ t: task }).toMatchInlineSnapshot(); } catch {} });",
        "it('none', () => {});",
      );
      const names = Object.keys(states);
      expect(Object.values(states)).toEqual(Array(names.length).fill('passed'));
      expect(reflecting(rec)).toEqual(names.filter((n) => n !== 'none'));
      expect('reflects' in rec).toBe(false);
    });

    it("for now: an id, by a matcher of vitest's handed the task, is vitest's own read: only chai's message, a package's own read and a snapshot's walk of the list reflect", async () => {
      const { rec, states } = await runWith(
        MATCHERS,
        ...COPY,
        "it('object', ({ task }) => { expect(task).toMatchObject({ id: pos }); });",
        "it('equal', ({ task }) => { expect({ t: task }).not.toEqual({ t: copy(task) }); });",
        "it('contain', ({ task }) => { expect([task]).toContain(task); });",
        "it('property', ({ task }) => { expect(task).toHaveProperty('id'); });",
        "it('asymmetric', ({ task }) => { expect(task).toEqual(expect.objectContaining({ id: expect.any(String) })); });",
        "it('poll', async ({ task }) => { await expect.poll(() => task).toMatchObject({ id: pos }); });",
        "it('own matcher', ({ task }) => { ext({ t: task }).not.toOwnEqual({ t: copy(task) }); });",
        "it('package matcher', ({ task }) => { ext(task).not.toHavePkgId('zz'); });",
        "it('snapshot', ({ task }) => { try { expect(task).toMatchSnapshot(); } catch {} });",
      );
      expect(Object.values(states)).toEqual(Array(9).fill('passed'));
      expect(reflecting(rec)).toEqual([
        'contain',
        'package matcher',
        'snapshot',
      ]);
    });

    it('a list, through a matcher: the test reflects', async () => {
      const { rec } = await run(
        "it('a', ({ task }) => { expect(task.file).toMatchObject({ tasks: expect.any(Array) }); });",
        "it('b', () => {});",
      );
      expect(reflecting(rec)).toEqual(['a']);
    });

    it("by the runner after a failure (an error holding the task, its retry): nothing; a matcher's message holding the id: the test", async () => {
      const { rec, states } = await run(
        "it('holds', ({ task }) => { throw Object.assign(new Error('e'), { task }); });",
        "it('retried', { retry: 1 }, ({ task }) => { throw Object.assign(new Error('e'), { task }); });",
        "it('message', ({ task }) => { expect(task).toBe(1); });",
        "it('plain', () => { expect(1).toBe(2); });",
      );
      expect(states).toEqual({
        holds: 'failed',
        retried: 'failed',
        message: 'failed',
        plain: 'failed',
      });
      expect(reflecting(rec)).toEqual(['message']);
      expect('reflects' in rec).toBe(false);
    });

    it('CANNOT BE TOLD: a list read by resolves and rejects of a promise already settled, with no frame of the test left: not seen', async () => {
      const { rec, states } = await run(
        "it('resolved', async ({ task }) => { await expect(Promise.resolve(task.file)).resolves.toMatchObject({ tasks: expect.any(Array) }); });",
        "it('rejected', async ({ task }) => { await expect(Promise.reject(task.file)).rejects.toMatchObject({ tasks: expect.any(Array) }); });",
      );
      expect(states).toEqual({ resolved: 'passed', rejected: 'passed' });
      expect(reflecting(rec)).toEqual([]);
    });

    it("for now: vitest reads the test's own id inside a log, a snapshot of any value, ctx.skip and ctx.annotate: vitest's own, as before", async () => {
      const { rec } = await run(
        "it('log', () => { console.log('x'); });",
        "it('snapshot', () => { try { expect(1).toMatchSnapshot(); } catch {} });",
        "it('skip', (ctx) => { ctx.skip(); });",
        "it('annotate', async (ctx) => { await ctx.annotate('n'); });",
        "it('none', () => { expect(1).toBe(1); });",
      );
      expect(reflecting(rec)).toEqual([]);
    });

    it("for now: under an aroundEach the runner's read of a failing test's error has the hook's frame below: that test reflects", async () => {
      const { rec } = await run(
        "describe('s', () => {",
        '  aroundEach(async (go) => { await go(); });',
        "  it('a', () => {});",
        "  it('holds', ({ task }) => { throw Object.assign(new Error('e'), { task }); });",
        '});',
        "it('b', ({ task }) => { throw Object.assign(new Error('e'), { task }); });",
      );
      expect(reflecting(rec)).toEqual(['s > holds']);
      expect('reflects' in rec).toBe(false);
    });
  },
);
