import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { Writable } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import type { Plugin } from 'vite';
import type { RunnerTestFile } from 'vitest';
import { createVitest } from 'vitest/node';
import type {
  CliOptions,
  InlineConfig,
  TestSpecification,
  Vitest,
} from 'vitest/node';
import { CACHED_NOTE, KEY } from './decision';
import {
  FAILED_WORDS,
  SUMMARY_WORDS,
  cachedSummary,
  canInject,
  cutTest,
  injectTree,
  rebuildTree,
  storeTree,
  summaryLine,
  type StoredTask,
} from './report';

const MODULES = resolve(import.meta.dirname, '../../../../node_modules');

type Files = Record<string, string>;
type Store = Map<string, StoredTask | string>;

const loads = (name: string) =>
  `import { appendFileSync } from 'node:fs';\nappendFileSync(process.env['LOADS']!, '${name}\\n');\n`;

const CASES = `${loads('cases')}import { describe, expect, it } from 'vitest';
let tries = 0;
it('a pass', () => { expect(1).toBe(1); });
describe('outer', () => {
  describe('inner', () => {
    it('deep equal', () => { expect({ a: 1, b: [1, 2] }).toEqual({ a: 1, b: [1, 3] }); });
  });
  it('with cause', () => { throw new TypeError('outer', { cause: new RangeError('inner') }); });
});
it.skip('skipped', () => {});
it.todo('todo');
it.each([1, 2])('each %i', (n) => { expect(n).toBeGreaterThan(0); });
describe.each(['x', 'y'])('group %s', (s) => {
  it('member', () => { expect(s.length).toBe(1); });
});
it('prints', () => { console.log('printed out'); console.error('printed err'); });
it('retried', { retry: 2 }, () => { tries++; if (tries < 2) throw new Error('first try'); });
it('meta', ({ task }) => { (task.meta as Record<string, unknown>).user = { n: 1 }; });
`;

const HOOK = `${loads('hook')}import { beforeAll, it } from 'vitest';
beforeAll(() => { throw new Error('setup broke'); });
it('never', () => {});
`;

const passing = (name: string, tests = 1) =>
  `${loads(name)}import { it } from 'vitest';\n${Array.from(
    { length: tests },
    (_, i) => `it('${name} ${i}', () => {});\n`,
  ).join('')}`;

function project(files: Files): string {
  const dir = mkdtempSync(join(tmpdir(), 'alibi-report-'));
  symlinkSync(MODULES, join(dir, 'node_modules'));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

type Go = {
  replay?: boolean;
  testOutput?: boolean;
  raw?: boolean;
  cli?: CliOptions;
  filters?: string[];
  test?: InlineConfig;
};

/** Stores each file's tree at its end; with `replay`, drops every stored file in `sort` and reports it from its tree. */
function helper(store: Store, go: Go): Plugin {
  const done = new WeakSet<Vitest>();
  const key = (project: string, moduleId: string) => `${project}\n${moduleId}`;
  return {
    name: 'alibi-report-helper',
    configureVitest({ vitest }) {
      if (done.has(vitest)) return;
      done.add(vitest);
      vitest.config.reporters.push({
        onTestModuleEnd(m) {
          if (go.replay) return;
          const task = (m as unknown as { task: RunnerTestFile }).task;
          const t = storeTree(task, { testOutput: go.testOutput ?? false });
          if (t !== undefined)
            store.set(
              key(m.project.name, m.moduleId),
              go.raw ? t : JSON.stringify(t),
            );
        },
      });
      if (go.replay) {
        const Previous = vitest.config.sequence.sequencer;
        class Dropping extends Previous {
          override sort = async (specs: TestSpecification[]) => {
            const keep: TestSpecification[] = [];
            for (const s of await super.sort(specs)) {
              const held = store.get(key(s.project.name, s.moduleId));
              const tree =
                typeof held === 'string'
                  ? (JSON.parse(held) as StoredTask)
                  : held;
              const file =
                tree &&
                rebuildTree(tree, s, {
                  testNamePattern: vitest.config.testNamePattern,
                });
              if (file) await injectTree(vitest, file);
              else keep.push(s);
            }
            return keep;
          };
        }
        vitest.config.sequence.sequencer = Dropping;
      }
      vitest.config.reporters.push(cachedSummary());
    },
  };
}

type Out = {
  out: string;
  code: typeof process.exitCode;
  loaded: string[];
  json: Record<string, unknown> | undefined;
  xml: string;
};

let runs = 0;

async function run(dir: string, store: Store, go: Go = {}): Promise<Out> {
  const name = `run-${++runs}`;
  let out = '';
  const stdout = new Writable({
    write(chunk, _encoding, done) {
      out += String(chunk);
      done();
    },
  });
  const loadsFile = join(dir, `${name}.loads`);
  const exitCode = process.exitCode;
  process.exitCode = undefined;
  let code: typeof process.exitCode;
  const v = await createVitest(
    {
      root: dir,
      config: false,
      watch: false,
      reporters: ['default'],
      outputFile: {
        json: join(dir, 'report.json'),
        junit: join(dir, 'report.xml'),
      },
      ...go.cli,
    },
    {
      plugins: [helper(store, go)],
      cacheDir: join(dir, '.vite'),
      logLevel: 'silent',
      test: {
        include: ['**/*.spec.ts'],
        fsModuleCache: false,
        maxWorkers: 1,
        env: { LOADS: loadsFile },
        ...go.test,
      },
    },
    { stdout, stderr: stdout },
  );
  try {
    await v.start(go.filters ?? []);
  } finally {
    await v.close();
    code = process.exitCode;
    process.exitCode = exitCode;
  }
  const read = (p: string) =>
    existsSync(join(dir, p)) ? readFileSync(join(dir, p), 'utf8') : '';
  const reporters = [go.cli?.reporters ?? []].flat();
  const json = reporters.includes('json') ? read('report.json') : '';
  return {
    // nx forces color on; the assertions read the text, as a plain run prints it
    out: stripVTControlCharacters(out),
    code,
    loaded: read(`${name}.loads`).split('\n').filter(Boolean),
    json:
      json === '' ? undefined : (JSON.parse(json) as Record<string, unknown>),
    xml: reporters.includes('junit') ? read('report.xml') : '',
  };
}

const esc = (s: string) => s.replace(/[()]/g, '\\$&');

/** Each difference the map names between a reported file and its recorded run, and nothing else. */
const NAMED = {
  console: (s: string) =>
    s
      .replace(/^(?:stdout|stderr) \| .*\n(?:.+\n)*\n/gm, '')
      .replace(/^ *<system-(out|err)>\n(?:.*\n)*? *<\/system-\1>\n/gm, ''),
  frame: (s: string) => s.replace(/^ +\d+\|.*\n|^ +\| +\^\n/gm, ''),
  annotation: (s: string) =>
    s
      .replace(new RegExp(`^ *❯ ${KEY}\\n *↳ ${esc(CACHED_NOTE)}\\n`, 'gm'), '')
      .replace(new RegExp(`^ *# ${KEY}: ${esc(CACHED_NOTE)}\\n`, 'gm'), '')
      .replace(
        new RegExp(
          `^ *<properties>\\n *<property name="${KEY}" value="${esc(CACHED_NOTE)}">\\n *</property>\\n *</properties>\\n`,
          'gm',
        ),
        '',
      ),
  timing: (s: string) =>
    s
      .replace(/^ +(?:Start at|Duration) .*\n/gm, '')
      .replace(/ timestamp="[^"]*"/g, ''),
  summary: (s: string) =>
    s.replace(
      new RegExp(
        `^\\d+ ran, \\d+ ${esc(SUMMARY_WORDS)}(?:, \\d+ ${esc(FAILED_WORDS)})?\\n`,
        'gm',
      ),
      '',
    ),
  /** junit prefixes a cause by mutating the error the default reporter printed first. */
  cause: (s: string) => s.replaceAll('Caused by: Caused by: ', 'Caused by: '),
};
type Named = keyof typeof NAMED;

/** Blank lines only separate blocks; every other line is compared. */
const without = (s: string, ...named: Named[]) =>
  named.reduce((t, n) => NAMED[n](t), s).replace(/\n{2,}/g, '\n');

type JsonTest = {
  title: string;
  status: string;
  meta?: Record<string, unknown>;
};
type JsonReport = {
  startTime?: number;
  numTotalTests: number;
  numFailedTests: number;
  testResults: { name: string; assertionResults: JsonTest[] }[];
};

function jsonWithout(j: Record<string, unknown> | undefined): JsonReport {
  const c = structuredClone(j) as JsonReport;
  delete c.startTime;
  for (const f of c.testResults)
    for (const a of f.assertionResults) delete a.meta?.[KEY];
  return c;
}

const tests = (j: Record<string, unknown> | undefined) =>
  (j as JsonReport).testResults.flatMap((f) => f.assertionResults);

/** For a comparison with another run: its own times. */
const times = (s: string) =>
  s.replace(/ \d+ms/g, ' Nms').replace(/ time="[^"]*"/g, '');

function jsonTimes(j: JsonReport): JsonReport {
  const strip = (o: unknown): unknown => {
    if (Array.isArray(o)) return o.map(strip);
    if (o === null || typeof o !== 'object') return o;
    return Object.fromEntries(
      Object.entries(o)
        .filter(([k]) => !['duration', 'startTime', 'endTime'].includes(k))
        .map(([k, v]) => [k, strip(v)]),
    );
  };
  return strip(j) as JsonReport;
}

async function recorded(files: Files, go: Go = {}) {
  const dir = project(files);
  const store: Store = new Map();
  const first = await run(dir, store, go);
  const second = await run(dir, store, { ...go, replay: true });
  return { dir, store, first, second };
}

const LONG = { timeout: 120_000 };

const SPEC = (dir: string, file: StoredTask, name = 'cases.spec.ts') => ({
  taskId: file.id,
  moduleId: join(dir, name),
});

const walk = (t: StoredTask): StoredTask[] => [
  t,
  ...(t.tasks ?? []).flatMap(walk),
];

describe('the stored tree', () => {
  it(
    'is plain data without links, the tool’s meta or its annotation, the same bytes each time',
    LONG,
    async () => {
      const dir = project({ 'cases.spec.ts': CASES });
      const store: Store = new Map();
      await run(dir, store, { raw: true });
      const tree = [...store.values()][0] as StoredTask;
      expect(JSON.parse(JSON.stringify(tree))).toEqual(tree);
      const keys = new Set(walk(tree).flatMap((t) => Object.keys(t)));
      for (const k of [
        'file',
        'suite',
        'filepath',
        'workerId',
        'concurrencyId',
        'logs',
      ])
        expect(keys.has(k)).toBe(false);
      expect(walk(tree).some((t) => KEY in (t['meta'] as object))).toBe(false);
      const file = rebuildTree(tree, SPEC(dir, tree))!;
      const marked = file.tasks.find((t) => t.name === 'meta')!;
      expect(marked.meta).toEqual({ user: { n: 1 }, [KEY]: { cached: true } });
      marked.meta = Object.fromEntries(Object.entries(marked.meta).reverse());
      expect(JSON.stringify(storeTree(file))).toBe(JSON.stringify(tree));
      const reversed = Object.fromEntries(
        Object.entries(tree).reverse(),
      ) as StoredTask;
      const again = storeTree(rebuildTree(reversed, SPEC(dir, tree))!);
      expect(JSON.stringify(again)).toBe(JSON.stringify(tree));
      expect(JSON.stringify(storeTree(file))).toBe(
        JSON.stringify(storeTree(file)),
      );
    },
  );

  it('keeps console logs only with testOutput', LONG, async () => {
    const dir = project({ 'cases.spec.ts': CASES });
    const store: Store = new Map();
    await run(dir, store, { raw: true, testOutput: true });
    const tree = [...store.values()][0] as StoredTask;
    const prints = walk(tree).find((t) => t.name === 'prints')!;
    expect(
      (prints['logs'] as { content: string }[]).map((l) => l.content),
    ).toEqual(['printed out\n', 'printed err\n']);
  });

  it(
    'is never made of a file that raised an error outside its tests: the caller is given nothing',
    LONG,
    async () => {
      const { first, second, store } = await recorded({ 'hook.spec.ts': HOOK });
      expect(first.loaded).toEqual(['hook']);
      expect(store.size).toBe(0);
      expect(second.loaded).toEqual(['hook']);
      expect(second.code).toBe(1);
    },
  );

  it(
    'gives one test’s own node by the runner’s id, and nothing for a suite or an unknown id',
    LONG,
    async () => {
      const dir = project({ 'cases.spec.ts': CASES });
      const store: Store = new Map();
      await run(dir, store, { raw: true });
      const tree = [...store.values()][0] as StoredTask;
      const deep = walk(tree).find((t) => t.name === 'deep equal')!;
      const cut = cutTest(tree, deep.id)!;
      expect(cut).toEqual(deep);
      expect(cut).not.toBe(deep);
      expect(cut['fullTestName']).toBe('outer > inner > deep equal');
      const errors = (cut['result'] as { errors: { diff: string }[] }).errors;
      expect(errors[0]!.diff).toContain('-     3,');
      const outer = walk(tree).find((t) => t.name === 'outer')!;
      expect(cutTest(tree, outer.id)).toBeUndefined();
      expect(cutTest(tree, `${tree.id}_99`)).toBeUndefined();
    },
  );

  it('is not rebuilt for a specification of another file', LONG, async () => {
    const dir = project({ 'cases.spec.ts': CASES });
    const store: Store = new Map();
    await run(dir, store, { raw: true });
    const tree = [...store.values()][0] as StoredTask;
    expect(
      rebuildTree(tree, { taskId: '1', moduleId: join(dir, 'x.spec.ts') }),
    ).toBeUndefined();
    const file = rebuildTree(tree, SPEC(dir, tree))!;
    expect(file.filepath).toBe(join(dir, 'cases.spec.ts'));
    expect(file.file).toBe(file);
    const outer = file.tasks.find((t) => t.name === 'outer')!;
    expect('suite' in outer).toBe(false);
    if (outer.type !== 'suite') throw new Error('outer is a suite');
    const inner = outer.tasks[0]!;
    expect(inner.suite).toBe(outer);
    expect(inner.file).toBe(file);
  });
});

describe('a dropped file', () => {
  it(
    'is never loaded, and the default, json and junit reporters read as its recorded run',
    LONG,
    async () => {
      const { first, second } = await recorded(
        { 'cases.spec.ts': CASES },
        { cli: { reporters: ['default', 'json', 'junit'] } },
      );
      expect(first.loaded).toEqual(['cases']);
      expect(second.loaded).toEqual([]);
      const all: Named[] = [
        'console',
        'frame',
        'annotation',
        'timing',
        'summary',
        'cause',
      ];
      expect(without(second.out, ...all)).toBe(without(first.out, ...all));
      expect(jsonWithout(second.json)).toEqual(jsonWithout(first.json));
      expect(without(second.xml, ...all)).toBe(without(first.xml, ...all));
      expect(first.xml).toContain('Caused by: Caused by: RangeError: inner');
      expect(second.xml).not.toContain('Caused by: Caused by:');
      expect(first.out).toContain('stdout | cases.spec.ts > prints');
      expect(second.out).not.toContain('printed out');
      expect(first.out).toMatch(/^ +\| +\^$/m);
      expect(second.out).not.toMatch(/^ +\| +\^$/m);
      expect(second.out).toContain(`↳ ${CACHED_NOTE}`);
      expect(second.xml).toContain(
        `<property name="${KEY}" value="${CACHED_NOTE}">`,
      );
      expect(first.xml).toContain('<system-out>');
      expect(second.xml).not.toContain('<system-out>');
      const cached = (t: JsonTest) =>
        (t.meta?.[KEY] as { cached?: boolean } | undefined)?.cached === true;
      expect(
        tests(second.json)
          .filter((t) => !cached(t))
          .map((t) => t.title),
      ).toEqual(['skipped', 'todo']);
      expect(tests(second.json).filter(cached)).toHaveLength(10);
      expect(
        tests(second.json).find((t) => t.title === 'meta')?.meta?.['user'],
      ).toEqual({ n: 1 });
      expect(second.out).toMatch(/✓ retried \d+ms \(retry x1\)/);
      expect(second.out).toContain('Caused by: RangeError: inner');
      expect(second.out).toContain(
        'Tests  2 failed | 8 passed | 1 skipped | 1 todo (12)',
      );
    },
  );

  it(
    'reads as its recorded run in the verbose and tap reporters',
    LONG,
    async () => {
      for (const reporter of ['verbose', 'tap']) {
        const { first, second } = await recorded(
          { 'cases.spec.ts': CASES },
          { cli: { reporters: [reporter] } },
        );
        expect(second.loaded).toEqual([]);
        const all: Named[] = [
          'console',
          'frame',
          'annotation',
          'timing',
          'summary',
        ];
        expect(without(second.out, ...all)).toBe(without(first.out, ...all));
        expect(second.out).toContain(
          reporter === 'tap' ? `# ${KEY}: ${CACHED_NOTE}` : `↳ ${CACHED_NOTE}`,
        );
      }
    },
  );

  it(
    'carries no mark for a stored it.skip or it.todo: verbose, tap and junit read as the recorded run there',
    LONG,
    async () => {
      const between = (text: string, from: string, to: string) => {
        const start = text.indexOf(from);
        const end = text.indexOf(to, start);
        expect([start >= 0, end > start]).toEqual([true, true]);
        return text.slice(start, end);
      };
      const cuts = {
        verbose: ['↓ cases.spec.ts > skipped', '✓ cases.spec.ts > each 1'],
        tap: ['ok 3 - skipped # SKIP', 'ok 5 - each 1'],
        junit: ['name="skipped"', 'name="each 1"'],
      } as const;
      for (const [reporter, [from, to]] of Object.entries(cuts)) {
        const { first, second } = await recorded(
          { 'cases.spec.ts': CASES },
          { cli: { reporters: [reporter] } },
        );
        const text = (o: Out) => (reporter === 'junit' ? o.xml : o.out);
        const part = between(text(second), from, to);
        expect(part).toBe(between(text(first), from, to));
        expect(part).not.toContain(KEY);
        expect(text(second)).toContain(CACHED_NOTE);
      }
    },
  );

  it('with testOutput prints what its tests printed, once', LONG, async () => {
    const { first, second } = await recorded(
      { 'cases.spec.ts': CASES },
      { testOutput: true, cli: { reporters: ['default', 'junit'] } },
    );
    const some: Named[] = ['frame', 'annotation', 'timing', 'summary', 'cause'];
    expect(without(second.out, ...some)).toBe(without(first.out, ...some));
    expect(without(second.xml, ...some)).toBe(without(first.xml, ...some));
    expect(second.out).toContain(
      'stdout | cases.spec.ts > prints\nprinted out',
    );
    expect(second.xml.split('printed out').length).toBe(2);
    expect(second.xml.split('printed err').length).toBe(2);
  });

  it(
    'rebuilds from its tree read back from JSON to the same report',
    LONG,
    async () => {
      const dir = project({ 'cases.spec.ts': CASES });
      const text: Store = new Map();
      const raw: Store = new Map();
      await run(dir, text, {});
      for (const [k, v] of text)
        raw.set(k, JSON.parse(v as string) as StoredTask);
      const fromText = await run(dir, text, {
        replay: true,
        cli: { reporters: ['default', 'json', 'junit'] },
      });
      const fromRaw = await run(dir, raw, {
        replay: true,
        raw: true,
        cli: { reporters: ['default', 'json', 'junit'] },
      });
      expect(without(fromText.out, 'timing')).toBe(
        without(fromRaw.out, 'timing'),
      );
      expect(jsonWithout(fromText.json)).toEqual(jsonWithout(fromRaw.json));
      expect(without(fromText.xml, 'timing')).toBe(
        without(fromRaw.xml, 'timing'),
      );
    },
  );
});

describe('the exit code', () => {
  it(
    'is 1 for a dropped file with a stored failure, and 0 when every file is dropped and none failed',
    LONG,
    async () => {
      const failing = await recorded({ 'cases.spec.ts': CASES });
      expect([failing.first.code, failing.second.code]).toEqual([1, 1]);
      expect(failing.second.loaded).toEqual([]);
      const ok = await recorded({
        'a.spec.ts': passing('a'),
        'b.spec.ts': passing('b'),
      });
      expect(ok.second.loaded).toEqual([]);
      expect(ok.second.out).toContain('Test Files  2 passed (2)');
      expect([ok.first.code, ok.second.code]).toEqual([undefined, undefined]);
    },
  );
});

describe('what the user asked for', () => {
  async function filtered(pattern: string) {
    const dir = project({ 'cases.spec.ts': CASES });
    const store: Store = new Map();
    await run(dir, store, {});
    const cli = { reporters: ['default', 'json'], testNamePattern: pattern };
    const fresh: Store = new Map();
    const plain = await run(dir, fresh, { cli, raw: true });
    const dropped = await run(dir, store, { replay: true, cli });
    const stored = JSON.parse([...store.values()][0] as string) as StoredTask;
    const testNamePattern = new RegExp(pattern);
    const rebuilt = rebuildTree(stored, SPEC(dir, stored), { testNamePattern });
    const trees = [[...fresh.values()][0] as StoredTask, storeTree(rebuilt!)!];
    return { plain, dropped, trees: trees.map(shape) };
  }
  const shape = (tree: StoredTask) =>
    walk(tree).map(
      (t) =>
        `${String(t['fullName'])}: ${t.mode} ${(t['result'] as { state?: string } | undefined)?.state ?? 'no result'}`,
    );
  const leftOutMeta = (j: JsonReport) => {
    for (const f of j.testResults)
      for (const a of f.assertionResults)
        if (a.title === 'meta') delete a.meta?.['user'];
    return j;
  };

  it(
    '-t: a dropped file reads as a plain run with the same pattern; a failure it leaves out fails nothing',
    LONG,
    async () => {
      const { plain, dropped, trees } = await filtered('a pass|member');
      expect(trees[1]).toEqual(trees[0]);
      expect(trees[0]).toContain(
        'cases.spec.ts > outer > inner: skip no result',
      );
      expect(trees[0]).toContain('cases.spec.ts > outer: skip skip');
      expect(dropped.loaded).toEqual([]);
      expect([plain.code, dropped.code]).toEqual([undefined, undefined]);
      const some: Named[] = ['annotation', 'timing', 'summary'];
      expect(times(without(dropped.out, ...some))).toBe(
        times(without(plain.out, ...some)),
      );
      expect(plain.out).toContain('Tests  3 passed | 9 skipped (12)');
      expect(jsonTimes(leftOutMeta(jsonWithout(dropped.json)))).toEqual(
        jsonTimes(jsonWithout(plain.json)),
      );
      const marked = tests(dropped.json).filter(
        (t) => t.meta?.[KEY] !== undefined,
      );
      expect(marked.map((t) => t.title)).toEqual([
        'a pass',
        'member',
        'member',
      ]);
    },
  );

  it(
    '-t: a kept failure still fails, a todo left out is skipped, and a test left out keeps its stored meta',
    LONG,
    async () => {
      const { plain, dropped, trees } = await filtered('deep');
      expect(trees[1]).toEqual(trees[0]);
      expect(trees[0]).toContain('cases.spec.ts > todo: skip no result');
      expect([plain.code, dropped.code]).toEqual([1, 1]);
      const some: Named[] = ['annotation', 'timing', 'summary', 'frame'];
      expect(times(without(dropped.out, ...some))).toBe(
        times(without(plain.out, ...some)),
      );
      expect(dropped.out).toContain('Tests  1 failed | 11 skipped (12)');
      const meta = (j: Record<string, unknown> | undefined) =>
        tests(j).find((t) => t.title === 'meta')?.meta;
      expect(meta(plain.json)).toEqual({});
      expect(meta(dropped.json)).toEqual({ user: { n: 1 } });
      expect(jsonTimes(leftOutMeta(jsonWithout(dropped.json)))).toEqual(
        jsonTimes(jsonWithout(plain.json)),
      );
    },
  );

  it(
    'a file filter reports only the files it names, and loads none',
    LONG,
    async () => {
      const dir = project({
        'a.spec.ts': passing('a'),
        'b.spec.ts': passing('b'),
      });
      const store: Store = new Map();
      await run(dir, store, {});
      const r = await run(dir, store, { replay: true, filters: ['a.spec'] });
      expect(r.loaded).toEqual([]);
      expect(r.out).toContain('✓ a.spec.ts (1 test)');
      expect(r.out).not.toContain('b.spec.ts');
      expect(r.out).toContain('Test Files  1 passed (1)');
    },
  );

  it(
    '--shard: each shard reports the files a plain run of that shard holds, and the two add up to the full run',
    LONG,
    async () => {
      const files = {
        'a.spec.ts': passing('a', 1),
        'b.spec.ts': passing('b', 2),
        'c.spec.ts': passing('c', 3),
      };
      const dir = project(files);
      const store: Store = new Map();
      const full = await run(dir, store, { cli: { reporters: ['json'] } });
      let total = 0;
      for (const shard of ['1/2', '2/2']) {
        const cli = { reporters: ['json'], shard };
        const plain = await run(dir, new Map(), { cli });
        const dropped = await run(dir, store, { replay: true, cli });
        expect(dropped.loaded).toEqual([]);
        const names = (j: Record<string, unknown> | undefined) =>
          (j as JsonReport).testResults.map((f) => f.name).sort();
        expect(names(dropped.json)).toEqual(names(plain.json));
        expect(names(dropped.json).length).toBeGreaterThan(0);
        total += (dropped.json as JsonReport).numTotalTests;
      }
      expect(total).toBe((full.json as JsonReport).numTotalTests);
    },
  );

  const PROJECTS: InlineConfig = {
    include: [],
    projects: [
      {
        extends: true,
        test: { name: 'p1', include: ['a.spec.ts', 'b.spec.ts'] },
      },
      {
        extends: true,
        test: { name: 'p2', include: ['a.spec.ts', 'c.spec.ts'] },
      },
    ],
  };

  it(
    'two projects holding one spec file: two trees, both reported, totals as the full run',
    LONG,
    async () => {
      const dir = project({
        'a.spec.ts': CASES,
        'b.spec.ts': passing('b'),
        'c.spec.ts': passing('c'),
      });
      const store: Store = new Map();
      const full = await run(dir, store, {
        test: PROJECTS,
        cli: { reporters: ['default', 'json'] },
      });
      expect([...store.keys()].map((k) => k.split('\n')[0]).sort()).toEqual([
        'p1',
        'p1',
        'p2',
        'p2',
      ]);
      const dropped = await run(dir, store, {
        replay: true,
        test: PROJECTS,
        cli: { reporters: ['default', 'json'] },
      });
      expect(dropped.loaded).toEqual([]);
      const totals = (s: string) => s.match(/^ +Tests {2}.*$/m)?.[0];
      expect(totals(dropped.out)).toBe(totals(full.out));
      expect(totals(full.out)).toContain('(26)');
      expect(
        (dropped.json as JsonReport).testResults.filter((f) =>
          f.name.endsWith('a.spec.ts'),
        ),
      ).toHaveLength(2);
      expect([full.code, dropped.code]).toEqual([1, 1]);
    },
  );

  it('--project reports only that project’s files', LONG, async () => {
    const dir = project({
      'a.spec.ts': passing('a'),
      'b.spec.ts': passing('b'),
      'c.spec.ts': passing('c'),
    });
    const store: Store = new Map();
    await run(dir, store, { test: PROJECTS });
    const r = await run(dir, store, {
      replay: true,
      test: PROJECTS,
      cli: { project: 'p2', reporters: ['default', 'json'] },
    });
    expect(r.loaded).toEqual([]);
    expect(r.out).not.toContain('b.spec.ts');
    expect(r.out).toContain('Test Files  2 passed (2)');
    const names = (r.json as JsonReport).testResults
      .map((f) => basename(f.name))
      .sort();
    expect(names).toEqual(['a.spec.ts', 'c.spec.ts']);
  });
});

describe('the summary line', () => {
  it('says how many tests ran and how many were cached', () => {
    expect(summaryLine(47, 109)).toBe(
      '47 ran, 109 cached (nothing they depend on changed)',
    );
    expect(summaryLine(3, 0)).toBeUndefined();
  });

  it(
    'is printed after vitest’s summary, counting from the marks, and not at all when nothing was cached',
    LONG,
    async () => {
      const dir = project({ 'a.spec.ts': passing('a', 2) });
      const store: Store = new Map();
      const first = await run(dir, store, {});
      writeFileSync(join(dir, 'b.spec.ts'), passing('b', 1));
      const second = await run(dir, store, { replay: true });
      expect(first.out).not.toContain(SUMMARY_WORDS);
      expect(second.loaded).toEqual(['b']);
      const lines = second.out.split('\n').filter((l) => l.trim() !== '');
      expect(lines.at(-1)).toBe(summaryLine(1, 2));
      expect(lines.at(-2)).toMatch(/^ +Duration /);
    },
  );

  it(
    'with several reporters lands after the default summary and the tap output, before the json file line',
    LONG,
    async () => {
      const dir = project({ 'a.spec.ts': passing('a', 2) });
      const store: Store = new Map();
      await run(dir, store, {});
      const r = await run(dir, store, {
        replay: true,
        cli: { reporters: ['default', 'tap', 'json'] },
      });
      const at = r.out.indexOf(summaryLine(0, 2)!);
      expect(at).toBeGreaterThan(r.out.lastIndexOf('Duration'));
      expect(at).toBeGreaterThan(r.out.lastIndexOf('1..'));
      expect(r.out.slice(at)).toContain('JSON report written to');
    },
  );
});

describe('the method a stored file is reported through', () => {
  it('is checked on the installed vitest', async () => {
    const v = await createVitest(
      { root: tmpdir(), config: false, watch: false, reporters: [] },
      {
        logLevel: 'silent',
        cacheDir: join(mkdtempSync(join(tmpdir(), 'alibi-report-')), '.vite'),
      },
    );
    try {
      expect(canInject(v)).toBe(true);
    } finally {
      await v.close();
    }
    expect(canInject({} as Vitest)).toBe(false);
    await expect(injectTree({} as Vitest, {} as never)).rejects.toThrow(
      '_reportFileTask',
    );
  });
});
