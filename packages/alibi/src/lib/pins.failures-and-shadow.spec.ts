import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createVitest } from 'vitest/node';
import type { JsonTestResults } from 'vitest/node';
import {
  edit,
  project,
  type Edit,
  type Files,
} from './pins.shared-state.support';
import { alibi, type Options } from './plugin';
import { WORDS } from './run';
import { Store, storeDir } from './store';

type Out = {
  code: number | string | undefined;
  tests: Record<string, string>;
  said: string[];
  cached: string[];
};

type Both = { tool: Out; plain: Out };

const counter = (dir: string) => `${dir}.count.txt`;

/** A project whose tests can count their runs in a file beside it, which the tool does not watch. */
function made(name: string, files: Files): string {
  const dir = project(name, files);
  writeFileSync(counter(dir), '0');
  return dir;
}

let runs = 0;

async function go(
  dir: string,
  o: { plugin?: boolean; options?: Options } = {},
): Promise<Out> {
  const n = ++runs;
  let out = '';
  const sink = new Writable({
    write(chunk, _e, done) {
      out += String(chunk);
      done();
    },
  });
  const json = join(dir, `.r${n}.json`);
  const exitCode = process.exitCode;
  process.exitCode = undefined;
  const v = await createVitest(
    {
      root: dir,
      config: false,
      watch: false,
      reporters: ['json'],
      outputFile: { json },
    },
    {
      plugins: o.plugin === false ? [] : [alibi(o.options)],
      cacheDir: join(dir, `.vite${n}`),
      logLevel: 'silent',
      test: {
        include: ['**/*.spec.ts'],
        fsModuleCache: false,
        maxWorkers: 2,
        env: { COUNT: counter(dir) },
      },
    },
    { stdout: sink, stderr: sink },
  );
  let code: Out['code'];
  try {
    await v.start([]);
  } finally {
    await v.close();
    code = process.exitCode ?? 0;
    process.exitCode = exitCode;
  }
  const tests: Record<string, string> = {};
  const cached: string[] = [];
  if (existsSync(json)) {
    const r = JSON.parse(readFileSync(json, 'utf8')) as JsonTestResults;
    for (const f of r.testResults) {
      const file = f.name.slice(dir.length + 1);
      if (f.message !== '')
        tests[`${file} (file)`] = `${f.status} ${f.message.split('\n')[0]}`;
      for (const a of f.assertionResults) {
        const name = `${file} > ${a.fullName}`;
        tests[name] =
          `${a.status} ${(a.failureMessages ?? []).map((m) => m.split('\n')[0]).join(' | ')}`.trim();
        const meta = a.meta as { alibi?: { cached?: boolean } } | undefined;
        if (meta?.alibi?.cached === true) cached.push(name);
      }
    }
  }
  return {
    code,
    tests,
    said: out.split('\n').filter((l) => l.startsWith('alibi: ')),
    cached: cached.sort(),
  };
}

/** A tool run, then a plain run from the same count, which then stands where the tool's run left it. */
async function both(dir: string, options?: Options): Promise<Both> {
  const start = readFileSync(counter(dir), 'utf8');
  const tool = await go(dir, { options });
  const end = readFileSync(counter(dir), 'utf8');
  writeFileSync(counter(dir), start);
  const plain = await go(dir, { plugin: false });
  writeFileSync(counter(dir), end);
  return { tool, plain };
}

const seen = (o: Out) => ({ code: o.code, tests: o.tests });

/** The names of the tests the store holds as reading the runner's list, in the file's order. */
const reflecting = (dir: string, file: string) => {
  const rec = new Store(storeDir(dir)).entry('', file)!.record;
  return rec.order.flatMap((id) =>
    rec.tests[id]?.reflects === true ? [rec.tests[id].name] : [],
  );
};

/** Every step, edits first, gives what a plain run gives. */
async function equal(
  dir: string,
  steps: readonly (readonly Edit[])[],
  options?: Options,
): Promise<Both[]> {
  const all: Both[] = [];
  for (const [i, step] of steps.entries()) {
    for (const e of step) edit(dir, e);
    const b = await both(dir, options);
    expect.soft(seen(b.tool), `step ${i + 1}`).toEqual(seen(b.plain));
    all.push(b);
  }
  return all;
}

const I =
  "import { describe, expect, it, beforeEach, onTestFinished, TestRunner } from 'vitest';\n";
const ZERO = "it('zero', () => {});\n";

describe(
  'a test that reads a task id, which is its index in its file',
  { timeout: 300_000 },
  () => {
    it('a test reads its own id; a sibling added above it runs it again, and it fails as in a plain run', async () => {
      const dir = made('id-own', {
        'id.spec.ts': `${I}it('first', () => {});\nit('r', ({ task }) => { expect(task.id.split('_').pop()).toBe('1'); });\n`,
      });
      const steps = await equal(dir, [
        [],
        [],
        [['id.spec.ts', "it('first'", `${ZERO}it('first'`]],
        [],
      ]);
      expect(steps[1]!.tool.cached).toEqual([
        'id.spec.ts > first',
        'id.spec.ts > r',
      ]);
      expect(steps[2]!.plain.tests['id.spec.ts > r']).toMatch(
        /^failed .*expected '2' to be '1'/,
      );
    });

    it('read in a hook, a fixture, onTestFinished, from a kept sibling, through getCurrentTest, of its suite: each as a plain run', async () => {
      const pos = (v: string, want: string) =>
        `expect(${v}.split('_').pop()).toBe('${want}')`;
      const dir = made('id-ways', {
        'hook.spec.ts': `${I}let seen = '';\nbeforeEach(({ task }) => { seen = task.id; });\nit('first', () => {});\nit('r', () => { ${pos('seen', '1')}; });\n`,
        'fixture.spec.ts': `${I}const it2 = it.extend<{ at: string }>({ at: async ({ task }, use) => { await use(task.id); } });\nit('first', () => {});\nit2('r', ({ at }) => { ${pos('at', '1')}; });\n`,
        'finished.spec.ts': `${I}it('first', () => {});\nit('r', ({ task }) => { onTestFinished(() => { ${pos('task.id', '1')}; }); });\n`,
        'sibling.spec.ts': `${I}let kept: { id: string } | undefined;\nit('first', ({ task }) => { kept = task; });\nit('r', () => { ${pos('kept!.id', '0')}; });\n`,
        'current.spec.ts': `${I}it('first', () => {});\nit('r', () => { ${pos('TestRunner.getCurrentTest()!.id', '1')}; });\n`,
        'suite.spec.ts': `${I}describe('a', () => { it('x', () => {}); });\ndescribe('b', () => { it('r', ({ task }) => { ${pos('task.suite!.id', '1')}; }); });\n`,
        'state.spec.ts': `${I}it('first', () => {});\nit('r', () => { expect(expect.getState().currentTestName).toBe('r'); });\n`,
      });
      const above: Edit[] = [
        'hook',
        'fixture',
        'finished',
        'sibling',
        'current',
        'state',
      ].map(
        (f) => [`${f}.spec.ts`, "it('first'", `${ZERO}it('first'`] as const,
      );
      above.push([
        'suite.spec.ts',
        "describe('a'",
        "describe('z', () => { it('y', () => {}); });\ndescribe('a'",
      ]);
      const steps = await equal(dir, [[], [], above, []]);
      expect(steps[1]!.tool.cached).toHaveLength(14);
      const failed = Object.entries(steps[2]!.plain.tests)
        .filter(([, v]) => v.startsWith('failed'))
        .map(([k]) => k)
        .sort();
      expect(failed).toEqual([
        'current.spec.ts > r',
        'finished.spec.ts > r',
        'fixture.spec.ts > r',
        'hook.spec.ts > r',
        'sibling.spec.ts > r',
        'suite.spec.ts > b r',
      ]);
    });

    it("vitest 5.1.0 has no vitest/suite; a spec that imports it fails to load, in the tool's run as in a plain run", async () => {
      const dir = made('id-suite', {
        'a.spec.ts': `${I}import { getCurrentTest } from 'vitest/suite';\nit('r', () => { void getCurrentTest; });\n`,
        'b.spec.ts': `${I}it('b', () => {});\n`,
      });
      const plain = await go(dir, { plugin: false });
      expect(plain.tests['a.spec.ts (file)']).toMatch(
        /^failed .*"\.\/suite" is not exported/,
      );
      expect(plain.code).toBe(1);
      const tool = await go(dir).catch((e: unknown) => String(e));
      expect(tool).toEqual(plain);
      expect(seen(await go(dir))).toEqual(seen(plain));
    });

    it.fails('known gap: the ids of the tests before it, read from the snapshot state expect.getState() hands out, are not seen', async () => {
      const dir = made('id-snapshot', {
        'a.spec.ts': `${I}it('first', () => { expect(1).toMatchInlineSnapshot('1'); });\nit('r', () => {\n  const s = expect.getState().snapshotState as unknown as { _testIdToKeys: Map<string, unknown> };\n  expect([...s._testIdToKeys.keys()].map((k) => k.split('_').pop())).toEqual(['0']);\n});\n`,
      });
      await equal(dir, [
        [],
        [],
        [
          [
            'a.spec.ts',
            "it('first'",
            "it('zero', () => { expect(0).toMatchInlineSnapshot('0'); });\nit('first'",
          ],
        ],
        [],
      ]);
    });

    it.fails("known gap: an id read by vitest's own matcher, for the test, is not seen; vitest's reads of a test's own id inside its call are not decided", async () => {
      const dir = made('id-matcher', {
        'a.spec.ts': `${I}it('first', () => {});\nit('r', ({ task }) => {\n  let moved = '';\n  try { expect(task).toMatchObject({ id: expect.stringMatching(/_1$/) }); } catch { moved = 'moved'; }\n  expect(moved).toBe('');\n});\n`,
      });
      await equal(dir, [
        [],
        [],
        [['a.spec.ts', "it('first'", `${ZERO}it('first'`]],
        [],
      ]);
    });

    it("the list read by vitest's own matcher, for the test that called it, is seen: a sibling added above runs it again, and it fails as in a plain run", async () => {
      const dir = made('list-matcher', {
        'a.spec.ts': `${I}it('first', () => {});\nit('r', ({ task }) => {\n  let moved = '';\n  try { expect(task.file).toMatchObject({ tasks: [expect.anything(), expect.anything()] }); } catch { moved = 'moved'; }\n  expect(moved).toBe('');\n});\n`,
      });
      const steps = await equal(dir, [
        [],
        [],
        [['a.spec.ts', "it('first'", `${ZERO}it('first'`]],
        [],
      ]);
      expect(steps[1]!.tool.cached).toEqual([
        'a.spec.ts > first',
        'a.spec.ts > r',
      ]);
      expect(steps[2]!.plain.tests['a.spec.ts > r']).toMatch(/^failed /);
      expect(reflecting(dir, 'a.spec.ts')).toEqual(['r']);
    });

    it('a test failing with an error that holds its task: the runner reads the ids and the list, the test does not reflect; each run as a plain run', async () => {
      const dir = made('id-error', {
        'a.spec.ts': `${I}it('first', () => {});\nit.fails('r', ({ task }) => { throw Object.assign(new Error('holds'), { task }); });\nit('m', ({ task }) => { try { expect(task.file).toMatchObject({ tasks: [] }); } catch {} });\n`,
      });
      const steps = await equal(dir, [
        [],
        [],
        [['a.spec.ts', "it('first'", `${ZERO}it('first'`]],
      ]);
      expect(reflecting(dir, 'a.spec.ts')).toEqual(['m']);
      expect(steps[2]!.tool.cached).toEqual([
        'a.spec.ts > first',
        'a.spec.ts > r',
      ]);
    });

    it.fails("known gap: a failure message that prints a task counts one key more than a plain run's: the tool turns on includeTaskLocation", async () => {
      const dir = made('task-message', {
        'a.spec.ts': `${I}it('r', ({ task }) => { expect(task).toBe(1); });\n`,
      });
      await equal(dir, [[]]);
    });
  },
);

describe(
  'shadow with a share: a candidate that does not fit the budget is passed over',
  { timeout: 300_000 },
  () => {
    it('seven runs in a row: every fast test of the file gets its turn while the slow one never fits', async () => {
      const dir = made('share-turns', {
        'a.spec.ts': `${I}const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));\nit('slow', async () => { await sleep(400); });\nit('f1', () => { expect(1).toBe(1); });\nit('f2', () => { expect(2).toBe(2); });\n`,
      });
      const verified: Record<string, number>[] = [];
      for (let i = 0; i < 7; i++) {
        const b = await both(dir, { shadow: { share: 0.5 } });
        expect.soft(seen(b.tool), `run ${i + 1}`).toEqual(seen(b.plain));
        verified.push({
          ...new Store(storeDir(dir)).entry('', 'a.spec.ts')!.record.verified,
        });
      }
      for (const [i, v] of verified.entries()) {
        expect(v['slow'], `run ${i + 1}`).toBe(verified[0]!['slow']);
        if (i === 0) continue;
        expect(v['f1'], `run ${i + 1}`).toBeGreaterThan(
          verified[i - 1]!['f1']!,
        );
        expect(v['f2'], `run ${i + 1}`).toBeGreaterThan(
          verified[i - 1]!['f2']!,
        );
      }
    });
  },
);

type Shape = { name: string; files: Files; writer: Edit };

/** A writer `w` and a reader `r` in `a.spec.ts`; the edit changes what `w` writes. */
const shape = (
  name: string,
  write: string,
  read: string,
  o: { head?: string; to?: string; files?: Files } = {},
): Shape => ({
  name,
  files: {
    ...o.files,
    'a.spec.ts': `${I}${o.head ?? ''}\nit('w', ({ task }) => { void task; ${write}; });\nit('r', ({ task }) => { void task; ${read}; });\n`,
  },
  writer: ['a.spec.ts', write, o.to ?? write.replace('= 1', '= 2')],
});

const STATEPKG: Files = {
  'node_modules/statepkg/package.json':
    '{ "name": "statepkg", "version": "1.0.0", "type": "module", "main": "index.js" }\n',
  'node_modules/statepkg/index.js':
    'let config = 0;\nexport function setConfig(v) { config = v; }\nexport function getConfig() { return config; }\n',
};

const SHAPES: Shape[] = [
  shape(
    'a property of globalThis',
    '(globalThis as any).shared = 1',
    'expect((globalThis as any).shared).toBe(1)',
  ),
  shape(
    'a bare global name',
    '(globalThis as any).gv = 1',
    'expect(gv).toBe(1)',
    { head: 'declare var gv: number;' },
  ),
  shape(
    'a property of process',
    '(process as any).myflag = 1',
    'expect((process as any).myflag).toBe(1)',
  ),
  shape(
    'a property of Array.prototype',
    '(Array.prototype as any).tag = 1',
    'expect(([] as any).tag).toBe(1)',
  ),
  shape(
    'a property of Math',
    '(Math as any).k = 1',
    'expect((Math as any).k).toBe(1)',
  ),
  shape(
    'task.file.meta',
    '(task.file.meta as any).x = 1',
    'expect((task.file.meta as any).x).toBe(1)',
  ),
  shape(
    'a property put on task.file',
    '(task.file as any).extra = 1',
    'expect((task.file as any).extra).toBe(1)',
  ),
  shape(
    'a function of a package that keeps state',
    'setConfig(1)',
    'expect(getConfig()).toBe(1)',
    {
      head: "import { getConfig, setConfig } from 'statepkg';",
      to: 'setConfig(2)',
      files: STATEPKG,
    },
  ),
  shape(
    "list.push, where the reader's result does not change when it is examined",
    'list.push(1)',
    'expect(list.length).toBeLessThan(2)',
    {
      head: 'const list: number[] = [];',
      to: 'list.push(1, 2)',
    },
  ),
];

const R = 'a.spec.ts > r';

describe(
  'state shared outside what the tool sees: the tool assumes there is none and does not check it',
  { timeout: 300_000 },
  () => {
    for (const s of SHAPES) {
      it(`the tool's stated limit (${s.name}): with shadow off the reader is reported from the store, and a plain run fails it`, async () => {
        const dir = made('a2-off', s.files);
        await equal(dir, [[], []]);
        edit(dir, s.writer);
        for (const step of ['edited', 'again']) {
          const { tool, plain } = await both(dir);
          expect(tool.tests[R], step).toBe('passed');
          expect(tool.cached, step).toContain(R);
          expect(tool.code, step).toBe(0);
          expect(plain.tests[R], step).toMatch(/^failed AssertionError/);
          expect(plain.code, step).toBe(1);
        }
      });

      it(`${s.name}: with shadow 'all' the same invocation finds it, says so and fails; the next run is a plain run's`, async () => {
        const dir = made('a2-all', s.files);
        const all: Options = { shadow: 'all' };
        await equal(dir, [[], []], all);
        edit(dir, s.writer);
        const { tool } = await both(dir, all);
        expect(tool.said).toContain(WORDS.mismatch(R));
        expect(tool.code).toBe(1);
        await equal(dir, [[], []], all);
      });
    }
  },
);

const COUNT =
  "import { readFileSync, writeFileSync } from 'node:fs';\nimport { k } from './lib';\nconst count = () => {\n  const n = Number(readFileSync(process.env['COUNT']!, 'utf8')) + 1;\n  writeFileSync(process.env['COUNT']!, String(n));\n  return n;\n};\nvoid count;\nvoid k;\n";

const FLIP = "it('p flip', () => { void k; expect(count() % 2).toBe(1); });\n";

/** A test that passes on every odd run of it, in a file that a change of `lib.ts` runs in part. */
const flipping = (name: string, extra: Files = {}) =>
  made(name, {
    'lib.ts': 'export const k = 1;\n',
    'p.spec.ts': `${I}${COUNT}${FLIP}it('p other', () => {});\n`,
    ...extra,
  });

const KEDIT: Edit = ['lib.ts', 'k = 1', 'k = 2'];

/** The next run of a flipping test passes: its count is odd. */
function passesNext(dir: string) {
  const n = Number(readFileSync(counter(dir), 'utf8'));
  if (n % 2 === 1) writeFileSync(counter(dir), String(n + 1));
}

describe(
  'flaky tests, each step compared with a plain run from the same count',
  { timeout: 300_000 },
  () => {
    it("a flip seen in a file that ran in part: flaky, the line, exit code 1, and every later run a plain run's", async () => {
      const dir = flipping('flip-part');
      const steps = await equal(dir, [[], [KEDIT], [], []]);
      expect(steps[1]!.tool.said).toContain(WORDS.flaky('p.spec.ts > p flip'));
      expect(steps[1]!.tool.code).toBe(1);
      const rec = new Store(storeDir(dir)).entry('', 'p.spec.ts')!.record;
      expect(rec.flaky).toEqual(['p flip']);
      expect(rec.pinned).toBe(true);
      expect(steps[3]!.tool.cached).toEqual([]);
    });

    it("two flaky tests in one group: both flaky, both lines, every later run a plain run's", async () => {
      const dir = made('flip-group', {
        'lib.ts': 'export const k = 1;\n',
        'g.spec.ts': `${I}${COUNT}let shared = 0;\nit('a', () => { shared = count(); expect(shared % 2).toBe(1); });\nit('b', () => { void k; expect(shared % 2).toBe(1); });\nit('c', () => {});\n`,
      });
      const steps = await equal(dir, [[], [KEDIT], [], []]);
      expect(steps[1]!.tool.said).toContain(WORDS.flaky('g.spec.ts > a'));
      expect(steps[1]!.tool.said).toContain(WORDS.flaky('g.spec.ts > b'));
      expect(
        new Store(storeDir(dir)).entry('', 'g.spec.ts')!.record.flaky.sort(),
      ).toEqual(['a', 'b']);
    });

    it.fails('known gap: a flaky test renamed, which passes the first time it runs under its new name, is reported from the store after that; a plain run fails it', async () => {
      const dir = flipping('flip-rename');
      await equal(dir, [[], [KEDIT]]);
      passesNext(dir);
      const later = await equal(dir, [
        [['p.spec.ts', "'p flip'", "'p flop'"]],
        [],
        [],
        [],
      ]);
      expect(later[0]!.tool.tests['p.spec.ts > p flop']).toBe('passed');
    });

    it.fails('known gap: a flaky test moved to another file, which passes the first time it runs there, is reported from the store after that; a plain run fails it', async () => {
      const dir = flipping('flip-move', {
        'q.spec.ts': `${I}${COUNT}it('q other', () => {});\n`,
      });
      await equal(dir, [[], [KEDIT]]);
      passesNext(dir);
      const later = await equal(dir, [
        [
          ['p.spec.ts', FLIP, ''],
          ['q.spec.ts', "it('q other'", `${FLIP}it('q other'`],
        ],
        [],
        [],
        [],
      ]);
      expect(later[0]!.tool.tests['q.spec.ts > p flip']).toBe('passed');
    });
  },
);
