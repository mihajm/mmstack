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

type Files = Record<string, string>;
type Outcome = { rec: Recording; states: Record<string, string> };

/** A real `node_modules` of links to the worktree's entries: what a run writes stays in the project. */
function modules(dir: string) {
  mkdirSync(join(dir, 'node_modules'));
  for (const name of readdirSync(MODULES))
    if (!name.startsWith('.') || name === '.bin' || name === '.pnpm')
      symlinkSync(join(MODULES, name), join(dir, 'node_modules', name));
}

async function run(files: Files): Promise<Outcome> {
  const dir = mkdtempSync(join(tmpdir(), 'alibi-stray-'));
  modules(dir);
  for (const [path, text] of Object.entries(files))
    writeFileSync(join(dir, path), text);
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

const LIB = [
  'export function late() { return 1; }',
  'export function own() { return 2; }',
  '',
].join('\n');

const spec = (...lines: string[]) =>
  [
    "import { it, expect, describe, beforeEach, afterEach, afterAll, vi } from 'vitest';",
    "import { late, own } from './h';",
    'const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));',
    ...lines,
    '',
  ].join('\n');

const LATE = 'fn:h.ts#late';

describe('code a test left running', { timeout: 60_000 }, () => {
  it('a timer set in one test that calls a function while the next test runs makes the file stray', async () => {
    const { rec, states } = await run({
      'h.ts': LIB,
      'a.spec.ts': spec(
        "it('a', () => { setTimeout(() => { late(); }, 5); });",
        "it('b', async () => { await sleep(40); expect(1).toBe(1); });",
      ),
    });
    expect(states).toEqual({ a: 'passed', b: 'passed' });
    expect(rec.tests['b']?.fns).toContain(LATE);
    expect(rec.stray).toBe(true);
  });

  it('a timer set in one test that writes a shared binding while the next test runs makes the file stray', async () => {
    const { rec, states } = await run({
      'h.ts': LIB,
      'a.spec.ts': spec(
        'let count = 0;',
        "it('a', () => { setTimeout(() => { count = 1; }, 5); });",
        "it('b', async () => { await sleep(40); expect(count).toBe(1); });",
      ),
    });
    expect(states).toEqual({ a: 'passed', b: 'passed' });
    expect(rec.stray).toBe(true);
  });

  it('a promise chain that outlives its test makes the file stray', async () => {
    const { rec, states } = await run({
      'h.ts': LIB,
      'a.spec.ts': spec(
        "it('a', () => { void sleep(5).then(() => late()); });",
        "it('b', async () => { await sleep(40); });",
      ),
    });
    expect(states).toEqual({ a: 'passed', b: 'passed' });
    expect(rec.tests['b']?.fns).toContain(LATE);
    expect(rec.stray).toBe(true);
  });

  it('a listener one test added that a later test fires makes the file stray', async () => {
    const { rec, states } = await run({
      'h.ts': [
        LIB,
        "import { EventEmitter } from 'node:events';",
        'export const bus = new EventEmitter();',
        '',
      ].join('\n'),
      'a.spec.ts': spec(
        "import { bus } from './h';",
        "it('a', () => { bus.on('x', () => { late(); }); });",
        "it('b', () => { bus.emit('x'); });",
      ),
    });
    expect(states).toEqual({ a: 'passed', b: 'passed' });
    expect(rec.tests['b']?.fns).toContain(LATE);
    expect(rec.stray).toBe(true);
  });
});

describe(
  "code that is its own test's, or no test's",
  { timeout: 60_000 },
  () => {
    it('a timer awaited inside its own test', async () => {
      const { rec, states } = await run({
        'h.ts': LIB,
        'a.spec.ts': spec(
          "it('a', async () => { await new Promise<void>((done) => setTimeout(() => { late(); done(); }, 5)); });",
          "it('b', () => { own(); });",
        ),
      });
      expect(states).toEqual({ a: 'passed', b: 'passed' });
      expect(rec.tests['a']?.fns).toContain(LATE);
      expect(rec.stray).toBe(false);
    });

    it('a timer a beforeEach set and the test awaited', async () => {
      const { rec, states } = await run({
        'h.ts': LIB,
        'a.spec.ts': spec(
          'let wait: Promise<void> = Promise.resolve();',
          'beforeEach(() => { wait = new Promise<void>((done) => setTimeout(() => { late(); done(); }, 5)); });',
          "it('a', async () => { await wait; });",
          "it('b', async () => { await wait; own(); });",
        ),
      });
      expect(states).toEqual({ a: 'passed', b: 'passed' });
      expect(rec.tests['a']?.fns).toContain(LATE);
      expect(rec.tests['b']?.fns).toContain(LATE);
      expect(rec.stray).toBe(false);
    });

    it('the tests of a concurrent suite, each running its own code while the others are open', async () => {
      const { rec, states } = await run({
        'h.ts': LIB,
        'a.spec.ts': spec(
          "describe.concurrent('pair', () => {",
          "  it('c1', async () => { await sleep(20); late(); });",
          "  it('c2', async () => { await sleep(5); own(); });",
          '});',
        ),
      });
      expect(states).toEqual({ 'pair > c1': 'passed', 'pair > c2': 'passed' });
      expect(rec.overlaps).toHaveLength(1);
      expect(rec.tests['pair > c1']?.fns).toContain(LATE);
      expect(rec.stray).toBe(false);
    });

    it('an interval a module starts while it loads, ticking during a test', async () => {
      const { rec, states } = await run({
        'h.ts': [
          LIB,
          'export const tick = setInterval(() => { late(); }, 2);',
          '',
        ].join('\n'),
        'a.spec.ts': spec(
          "import { tick } from './h';",
          'afterAll(() => clearInterval(tick));',
          "it('a', async () => { await sleep(30); });",
          "it('b', async () => { await sleep(30); });",
        ),
      });
      expect(states).toEqual({ a: 'passed', b: 'passed' });
      expect(rec.tests['b']?.fns).toContain(LATE);
      expect(rec.stray).toBe(false);
    });

    it('fake timers the test itself advances', async () => {
      const { rec, states } = await run({
        'h.ts': LIB,
        'a.spec.ts': spec(
          "it('a', () => { vi.useFakeTimers(); setTimeout(() => { late(); }, 100); vi.advanceTimersByTime(100); vi.useRealTimers(); });",
          "it('b', async () => { await sleep(5); own(); });",
        ),
      });
      expect(states).toEqual({ a: 'passed', b: 'passed' });
      expect(rec.tests['a']?.fns).toContain(LATE);
      expect(rec.stray).toBe(false);
    });

    it('an afterEach that cleans up after the same test', async () => {
      const { rec, states } = await run({
        'h.ts': LIB,
        'a.spec.ts': spec(
          'let timer: ReturnType<typeof setTimeout> | undefined;',
          'afterEach(() => { clearTimeout(timer); late(); });',
          "it('a', () => { timer = setTimeout(() => { own(); }, 5); });",
          "it('b', async () => { await sleep(20); });",
        ),
      });
      expect(states).toEqual({ a: 'passed', b: 'passed' });
      expect(rec.tests['a']?.fns).toContain(LATE);
      expect(rec.stray).toBe(false);
    });
  },
);
