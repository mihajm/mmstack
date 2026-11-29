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
import type { TestCase, TestRunResult, Vitest } from 'vitest/node';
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

/** Runs the project; `cancelIn` cancels the run that many milliseconds after the test of that name starts. */
async function run(
  files: Files,
  cancelIn?: { test: string; ms: number },
): Promise<Outcome> {
  const dir = mkdtempSync(join(tmpdir(), 'alibi-selfskip-'));
  modules(dir);
  for (const [path, text] of Object.entries(files))
    writeFileSync(join(dir, path), text);
  const plugin = alibi({ internalRecordOnly: true });
  const exitCode = process.exitCode;
  let v: Vitest | undefined;
  const canceller = {
    onTestCaseReady(t: TestCase) {
      if (cancelIn !== undefined && t.name === cancelIn.test)
        setTimeout(
          () => void v?.cancelCurrentRun('keyboard-input'),
          cancelIn.ms,
        );
    },
  };
  v = await createVitest(
    { root: dir, config: false, reporters: [canceller], watch: false },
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
  'export function before() { return 1; }',
  'export function after() { return 2; }',
  'export function next() { return 3; }',
  'export function skipNow(ctx: { skip(): void }) { ctx.skip(); }',
  '',
].join('\n');

const spec = (...lines: string[]) =>
  [
    "import { it, expect, describe, beforeEach, afterEach, onTestFinished } from 'vitest';",
    "import { before, after, next, skipNow } from './h';",
    'const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));',
    ...lines,
    '',
  ].join('\n');

const BEFORE = 'fn:h.ts#before';
const AFTER = 'fn:h.ts#after';
const NEXT = 'fn:h.ts#next';

describe('a test that skips itself while it runs', { timeout: 60_000 }, () => {
  it('ends its window at the skip: what ran up to it is its own, the next test is not', async () => {
    const { rec, states } = await run({
      'h.ts': LIB,
      'a.spec.ts': spec(
        "it('a', (ctx) => { before(); ctx.skip(); after(); });",
        "it('b', () => { next(); });",
      ),
    });
    expect(states).toEqual({ a: 'skipped', b: 'passed' });
    expect(rec.tests['a']).toMatchObject({
      window: true,
      skipped: false,
      ended: 'skip',
    });
    expect(rec.tests['a']?.fns).toContain(BEFORE);
    expect(rec.tests['a']?.fns).not.toContain(AFTER);
    expect(rec.tests['a']?.fns).not.toContain(NEXT);
    expect(rec.tests['b']?.fns).toContain(NEXT);
    expect('ended' in rec.tests['b']!).toBe(false);
    expect(rec.overlaps).toEqual([]);
  });

  it('skip with a condition: true skips, false runs on; a skip at collection is not a self-skip', async () => {
    const { rec, states } = await run({
      'h.ts': LIB,
      'a.spec.ts': spec(
        "it('yes', (ctx) => { before(); ctx.skip(true, 'why'); after(); });",
        "it('no', (ctx) => { ctx.skip(false); after(); });",
        "it.skip('collected', () => { after(); });",
        "it('last', () => { next(); });",
      ),
    });
    expect(states).toEqual({
      yes: 'skipped',
      no: 'passed',
      collected: 'skipped',
      last: 'passed',
    });
    expect(rec.tests['yes']).toMatchObject({ window: true, ended: 'skip' });
    expect(rec.tests['yes']?.fns).not.toContain(NEXT);
    expect(rec.tests['no']?.fns).toContain(AFTER);
    expect('ended' in rec.tests['no']!).toBe(false);
    expect(rec.tests['collected']).toMatchObject({
      window: false,
      skipped: true,
    });
    expect('ended' in rec.tests['collected']!).toBe(false);
    expect(rec.overlaps).toEqual([]);
  });

  it('a skip thrown from a function the test calls', async () => {
    const { rec, states } = await run({
      'h.ts': LIB,
      'a.spec.ts': spec(
        "it('a', (ctx) => { before(); skipNow(ctx); after(); });",
        "it('b', () => { next(); });",
      ),
    });
    expect(states).toEqual({ a: 'skipped', b: 'passed' });
    expect(rec.tests['a']).toMatchObject({ window: true, ended: 'skip' });
    expect(rec.tests['a']?.fns).toContain('fn:h.ts#skipNow');
    expect(rec.tests['a']?.fns).not.toContain(NEXT);
  });

  it('a skip from a beforeEach: the body never runs', async () => {
    const { rec, states } = await run({
      'h.ts': LIB,
      'a.spec.ts': spec(
        "describe('s', () => {",
        '  beforeEach((ctx) => { before(); ctx.skip(); });',
        "  it('a', () => { after(); });",
        '});',
        "it('b', () => { next(); });",
      ),
    });
    expect(states).toEqual({ 's > a': 'skipped', b: 'passed' });
    expect(rec.tests['s > a']).toMatchObject({ window: true, ended: 'skip' });
    expect(rec.tests['s > a']?.fns).toContain(BEFORE);
    expect(rec.tests['s > a']?.fns).not.toContain(AFTER);
    expect(rec.tests['s > a']?.fns).not.toContain(NEXT);
  });

  it('a skip from an afterEach, after the body passed', async () => {
    const { rec, states } = await run({
      'h.ts': LIB,
      'a.spec.ts': spec(
        "describe('s', () => {",
        '  afterEach((ctx) => { after(); ctx.skip(); });',
        "  it('a', () => { before(); });",
        '});',
        "it('b', () => { next(); });",
      ),
    });
    expect(states).toEqual({ 's > a': 'skipped', b: 'passed' });
    expect(rec.tests['s > a']).toMatchObject({ window: true, ended: 'skip' });
    expect(rec.tests['s > a']?.fns).toEqual(
      expect.arrayContaining([BEFORE, AFTER]),
    );
    expect(rec.tests['s > a']?.fns).not.toContain(NEXT);
  });

  it('a skip inside a concurrent test: its sibling stays open, and runs on after the skip alone', async () => {
    const { rec, states } = await run({
      'h.ts': LIB,
      'a.spec.ts': spec(
        "describe.concurrent('c', () => {",
        "  it('skips', async (ctx) => { await sleep(5); before(); ctx.skip(); });",
        "  it('runs', async () => { await sleep(40); next(); });",
        '});',
        "it('b', () => { after(); });",
      ),
    });
    expect(states).toEqual({
      'c > skips': 'skipped',
      'c > runs': 'passed',
      b: 'passed',
    });
    expect(rec.tests['c > skips']).toMatchObject({
      window: true,
      ended: 'skip',
    });
    expect(rec.tests['c > skips']?.fns).toContain(BEFORE);
    expect(rec.tests['c > skips']?.fns).not.toContain(NEXT);
    expect(rec.tests['c > runs']?.fns).toContain(NEXT);
    expect(rec.tests['c > skips']?.fns).not.toContain(AFTER);
    expect(rec.overlaps).toEqual([['c > skips', 'c > runs']]);
    expect(rec.stray).toBe(false);
  });

  it('with retry: a failed attempt, then a skip; with repeats: a skip on the second', async () => {
    const { rec, states } = await run({
      'h.ts': LIB,
      'a.spec.ts': spec(
        'let tries = 0;',
        "it('retried', { retry: 2 }, (ctx) => { tries++; if (tries === 1) { before(); throw new Error('first'); } ctx.skip(); });",
        'let reps = 0;',
        "it('repeated', { repeats: 2 }, (ctx) => { reps++; if (reps === 2) { after(); ctx.skip(); } });",
        "it('b', () => { next(); });",
      ),
    });
    expect(states).toEqual({
      retried: 'skipped',
      repeated: 'skipped',
      b: 'passed',
    });
    expect(rec.tests['retried']).toMatchObject({ window: true, ended: 'skip' });
    expect(rec.tests['retried']?.fns).toContain(BEFORE);
    expect(rec.tests['retried']?.fns).not.toContain(AFTER);
    expect(rec.tests['repeated']).toMatchObject({
      window: true,
      ended: 'skip',
    });
    expect(rec.tests['repeated']?.fns).toContain(AFTER);
    expect(rec.tests['repeated']?.fns).not.toContain(NEXT);
    expect(rec.overlaps).toEqual([]);
  });

  it('a test cut short by a cancelled run ended without a result; the test after it never opened', async () => {
    const { rec, states } = await run(
      {
        'h.ts': LIB,
        'a.spec.ts': spec(
          "it('slow', async () => { before(); await sleep(300); });",
          "it('b', () => { next(); });",
        ),
      },
      { test: 'slow', ms: 50 },
    );
    expect(states).toEqual({ slow: 'skipped', b: 'skipped' });
    expect(rec.tests['slow']).toMatchObject({ window: true, ended: 'none' });
    expect(rec.tests['slow']?.fns).toContain(BEFORE);
    expect(rec.tests['b']).toMatchObject({ window: false });
    expect('ended' in rec.tests['b']!).toBe(false);
  });
});
