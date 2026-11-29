import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Writable } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import type { Plugin } from 'vite';
import { createVitest } from 'vitest/node';
import type {
  InlineConfig,
  Reporter,
  TestCase,
  TestRunResult,
} from 'vitest/node';
import {
  CACHED_NOTE,
  DECISION_FORMAT,
  KEY,
  PROVIDED,
  decisionPath,
  type DecidedTest,
} from './decision';
import { names, placeKey } from './pick';
import { alibi, type AlibiPlugin } from './plugin';
import { recording, type Recording } from './recording';

const MODULES = resolve(import.meta.dirname, '../../../../node_modules');

const LOG = [
  "import { appendFileSync } from 'node:fs';",
  "import { fileURLToPath } from 'node:url';",
  "const at = fileURLToPath(new URL('./log.txt', import.meta.url));",
  "export const log = (s: string) => appendFileSync(at, s + '\\n');",
  '',
].join('\n');

const CASES = [
  "import { it, expect, describe, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';",
  "import { log } from './log';",
  "beforeAll(() => log('beforeAll'));",
  "afterAll(() => log('afterAll'));",
  "beforeEach((ctx) => log('beforeEach ' + ctx.task.name));",
  "afterEach((ctx) => log('afterEach ' + ctx.task.name));",
  "it('pass', () => { log('body pass'); expect(1).toBe(1); });",
  "it('toBe', () => { log('body toBe'); expect(1).toBe(2); });",
  "it('toEqual', () => { log('body toEqual'); expect({ a: 1, b: [1, 2] }).toEqual({ a: 1, b: [1, 3] }); });",
  "it('cause', () => { log('body cause'); throw new TypeError('outer', { cause: new RangeError('inner') }); });",
  "it('soft', () => { log('body soft'); expect.soft(1).toBe(2); expect.soft('a').toBe('b'); });",
  "it.each([1, 2, 3])('each %i', (n) => { log('body each ' + n); expect(n).not.toBe(2); });",
  "it.fails('fails', () => { log('body fails'); expect(1).toBe(2); });",
  'let tries = 0;',
  "it('retry', { retry: 2 }, () => { log('body retry'); tries++; expect(tries).toBe(2); });",
  "describe('pair', () => {",
  "  it.concurrent('c1', async () => { log('body c1'); await new Promise((ok) => setTimeout(ok, 5)); });",
  "  it.concurrent('c2', async () => { log('body c2'); expect(1).toBe(2); });",
  '});',
  "it('snap', () => { log('body snap'); expect({ x: 1 }).toMatchSnapshot(); });",
  "it.skip('skipped', () => { log('body skipped'); });",
  "it.todo('later');",
  "describe('all replayed', () => {",
  "  beforeAll(() => log('beforeAll all replayed'));",
  "  afterAll(() => log('afterAll all replayed'));",
  "  it('r1', () => { log('body r1'); });",
  "  it('r2', () => { log('body r2'); });",
  '});',
  "describe.each(['x', 'y'])('table %s', (k) => {",
  "  it('row', () => { log('body row ' + k); expect(k).toBe('x'); });",
  '});',
  '',
].join('\n');

const HELPERS = [
  "import { it } from 'vitest';",
  "import { log } from './log';",
  "export function make(name: string) { it(name, () => { log('body ' + name); }); }",
  '',
].join('\n');

const MADE = [
  "import { it } from 'vitest';",
  "import { log } from './log';",
  "import { make } from './helpers';",
  "make('helper one');",
  "make('helper two');",
  "it('plain', () => { log('body plain'); });",
  '',
].join('\n');

const FILES: Record<string, string> = {
  'log.ts': LOG,
  'cases.spec.ts': CASES,
  'helpers.ts': HELPERS,
  'made.spec.ts': MADE,
};

/** A test's own node as a reporter sees it, without its links to the suite and the file. */
type Node = Record<string, unknown>;

type Outcome = {
  plugin: AlibiPlugin;
  result: TestRunResult;
  stdout: string;
  json: Json;
  junit: string;
  /** What the tests appended to the log in this run. */
  log: string[];
  nodes: Map<string, Node>;
  states: Record<string, string>;
};

type Json = {
  numFailedTests: number;
  numPassedTests: number;
  numPendingTests: number;
  numTodoTests: number;
  success: boolean;
  testResults: {
    name: string;
    status: string;
    message: string;
    assertionResults: Record<string, unknown>[];
  }[];
};

function node(test: TestCase): Node {
  const task = (test as unknown as { task: Record<string, unknown> }).task;
  const out: Node = {};
  for (const [k, v] of Object.entries(task))
    if (k !== 'suite' && k !== 'file') out[k] = v;
  const own = JSON.parse(JSON.stringify(out)) as Node;
  const meta = { ...(own['meta'] as Record<string, unknown>) };
  delete meta['alibi'];
  own['meta'] = meta;
  return own;
}

/** Provides the folder of decision files, as the main process will, and keeps every test's node. */
function decisions(folder: string, nodes: Map<string, Node>): Plugin {
  const keep: Reporter = {
    onTestCaseResult(test) {
      nodes.set(test.id, node(test));
    },
  };
  return {
    name: 'alibi-test-decisions',
    configureVitest({ project, vitest }) {
      project.provide(PROVIDED as never, folder as never);
      vitest.config.reporters.push(keep);
    },
  };
}

class Sink extends Writable {
  text = '';
  override _write(chunk: Buffer, _e: string, done: () => void) {
    this.text += chunk.toString();
    done();
  }
}

/** A real `node_modules` of links to the worktree's entries: what a run writes there stays in the project. */
function modules(dir: string) {
  mkdirSync(join(dir, 'node_modules'));
  for (const name of readdirSync(MODULES))
    if (!name.startsWith('.') || name === '.bin' || name === '.pnpm')
      symlinkSync(join(MODULES, name), join(dir, 'node_modules', name));
}

function project(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'alibi-replay-'));
  modules(dir);
  for (const [path, text] of Object.entries(files))
    writeFileSync(join(dir, path), text);
  return dir;
}

let runs = 0;

async function run(
  dir: string,
  folder: string,
  test: InlineConfig = {},
  reporters: string[] = ['default', 'json', 'junit'],
): Promise<Outcome> {
  const n = ++runs;
  const logFile = join(dir, 'log.txt');
  const before = existsSync(logFile) ? readFileSync(logFile, 'utf8').length : 0;
  const nodes = new Map<string, Node>();
  const plugin = alibi({ internalRecordOnly: true });
  const stdout = new Sink();
  const out = { json: join(dir, `r${n}.json`), junit: join(dir, `r${n}.xml`) };
  const exitCode = process.exitCode;
  const v = await createVitest(
    {
      root: dir,
      config: false,
      watch: false,
      reporters,
      outputFile: out,
    },
    {
      plugins: [plugin, decisions(folder, nodes)],
      cacheDir: join(dir, `.vite${n}`),
      logLevel: 'silent',
      test: {
        include: ['**/*.spec.ts'],
        fsModuleCache: false,
        maxWorkers: 1,
        ...test,
      },
    },
    { stdout, stderr: stdout },
  );
  let result: TestRunResult;
  try {
    result = await v.start();
  } finally {
    await v.close();
    process.exitCode = exitCode;
  }
  const states = Object.fromEntries(
    result.testModules.flatMap((m) =>
      [...m.children.allTests()].map((t) => [
        `${m.moduleId.split('/').pop()} > ${t.fullName}`,
        t.result().state,
      ]),
    ),
  );
  return {
    plugin,
    result,
    stdout: stdout.text,
    json: JSON.parse(readFileSync(out.json, 'utf8')) as Json,
    junit: readFileSync(out.junit, 'utf8'),
    log: existsSync(logFile)
      ? readFileSync(logFile, 'utf8').slice(before).split('\n').filter(Boolean)
      : [],
    nodes,
    states,
  };
}

/** The recordings of a run by spec key. */
function recordings(o: Outcome): Map<string, Recording> {
  const t = o.plugin.tree();
  const out = new Map<string, Recording>();
  if (t === undefined) return out;
  for (const a of o.plugin.arrivals) {
    if (a.recording === undefined) continue;
    out.set(a.key, recording(t, a.key, a.recording, a.windows, a.text));
  }
  return out;
}

type Replayable = (spec: string, name: string) => boolean;

/** Decision files cut from a full run, by hand: the places of the tests seen, and a node for each replayable test. */
function write(
  folder: string,
  o: Outcome,
  replayable: Replayable,
  format: number = DECISION_FORMAT,
) {
  mkdirSync(folder, { recursive: true });
  const recs = recordings(o);
  for (const a of o.plugin.arrivals) {
    const rec = recs.get(a.key);
    if (rec === undefined || a.recording === undefined) continue;
    const byTask = new Map(Object.values(rec.tests).map((t) => [t.task, t]));
    const places: Record<string, string> = {};
    for (const c of a.recording.collected) {
      const cb = byTask.get(c.id)?.cb;
      if (cb !== undefined && c.line > 0)
        places[placeKey(c.line, c.column)] = cb;
    }
    const tests: Record<string, DecidedTest> = {};
    for (const [name, t] of Object.entries(rec.tests)) {
      const replay = o.nodes.get(t.task);
      const may = replay !== undefined && replayable(a.key, name);
      tests[name] = {
        ...(t.cb === undefined ? {} : { cb: t.cb }),
        ...(may ? { replay } : t.skipped ? {} : { run: true }),
      };
    }
    writeFileSync(
      decisionPath(folder, a.project, a.moduleId),
      JSON.stringify({ format, places, tests }),
    );
  }
}

/**
 * The default reporter's text without what differs between any two runs: the clock, the report paths, and
 * vitest's hint about worker startup, which it prints when spawning took long enough.
 */
const defaultText = (o: Outcome) =>
  stripVTControlCharacters(o.stdout)
    .split('\n')
    .filter(
      (l) =>
        l.trim() !== '' &&
        !/^\s*(Start at|Duration|Isolate)\s/.test(l) &&
        !l.includes('report written to') &&
        !l.includes('faster with isolate: false'),
    )
    .map((l) => l.replace(/\) \d+ms$/, ') ?ms'))
    .join('\n');

/** The verbose and tap text without the clock, the report paths and timings. */
const textOf = (o: Outcome) =>
  defaultText(o)
    .split('\n')
    .map((l) => l.replace(/ # time=[\d.]+ms/, ''))
    .join('\n');

/** The default, verbose and tap text without the tool's own annotation of a replayed test. */
const withoutTool = (text: string) =>
  text
    .split('\n')
    .filter(
      (l) =>
        !/^\s*❯ alibi$/.test(l) &&
        !l.endsWith(`↳ ${CACHED_NOTE}`) &&
        !l.endsWith(`# ${KEY}: ${CACHED_NOTE}`),
    )
    .join('\n');

/** Junit's text without the tool's own annotation of a replayed test, and the properties it alone opened. */
const withoutToolProperty = (text: string) =>
  text
    .replace(
      new RegExp(
        `\\n\\s*<property name="${KEY}" value="${CACHED_NOTE.replace(/[()]/g, '\\$&')}">\\s*</property>`,
        'g',
      ),
      '',
    )
    .replace(/\n\s*<properties>\s*<\/properties>/g, '');

/** Junit's text without times; vitest itself prefixes a cause twice in some runs and once in others. */
const junitText = (o: Outcome) =>
  o.junit
    .replace(/ (time|timestamp)="[^"]*"/g, '')
    .replaceAll('Caused by: Caused by:', 'Caused by:');

/** The json report without the clock and `meta`, with the duration only of the tests named. */
const jsonView = (o: Outcome, timed: Set<unknown>) => ({
  counts: [
    o.json.numFailedTests,
    o.json.numPassedTests,
    o.json.numPendingTests,
    o.json.numTodoTests,
    o.json.success,
  ],
  files: o.json.testResults.map((f) => ({
    name: f.name.split('/').pop(),
    status: f.status,
    message: f.message,
    tests: f.assertionResults.map((t) => {
      return Object.fromEntries(
        Object.entries(t).filter(
          ([k]) =>
            k !== 'meta' && (k !== 'duration' || timed.has(t['fullName'])),
        ),
      );
    }),
  })),
});

const cachedMeta = (meta: unknown) =>
  JSON.stringify(meta) === JSON.stringify({ alibi: { cached: true } });

const sorted = (l: string[]) => [...l].sort();
const runOf = (log: string[]) =>
  sorted(log.filter((l) => !/^(beforeAll|afterAll)/.test(l)));

const HELPED = ['body helper one', 'body helper two'];

describe(
  'a run in part against the installed vitest',
  { timeout: 120_000 },
  () => {
    let dir = '';
    let first: Outcome;
    let all: Outcome;
    const allFolder = () => join(dir, 'all');

    beforeAll(async () => {
      dir = project(FILES);
      first = await run(dir, join(dir, 'none'));
      write(allFolder(), first, () => true);
      all = await run(dir, allFolder());
    });

    it('runs everything when there is no decision file, and records every window', () => {
      expect(sorted(first.log.filter((l) => l.startsWith('body ')))).toEqual(
        sorted(
          [
            'pass',
            'toBe',
            'toEqual',
            'cause',
            'soft',
            'each 1',
            'each 2',
            'each 3',
            'fails',
            'retry',
            'retry',
            'c1',
            'c2',
            'snap',
            'r1',
            'r2',
            'row x',
            'row y',
            'plain',
            'helper one',
            'helper two',
          ].map((n) => `body ${n}`),
        ),
      );
      expect(first.result.unhandledErrors).toEqual([]);
      for (const rec of recordings(first).values())
        for (const t of Object.values(rec.tests))
          expect(t.window).toBe(!t.skipped);
    });

    it('with every test replayed: no body, no beforeEach or afterEach; suite hooks run; untied tests run', () => {
      expect(sorted(all.log)).toEqual(
        sorted([
          'beforeAll',
          'beforeAll all replayed',
          'afterAll all replayed',
          'afterAll',
          ...HELPED,
        ]),
      );
      expect(all.states).toEqual(first.states);
      expect(all.result.unhandledErrors).toEqual([]);
    });

    it('with every test replayed: the default reporter reads as the full run but for the tool annotation under each failure', () => {
      expect(withoutTool(defaultText(all))).toBe(
        defaultText(first).replace(/\n\s*Snapshots\s+1 written/, ''),
      );
      expect(defaultText(all).split(`↳ ${CACHED_NOTE}`)).toHaveLength(9);
    });

    it('with every test replayed: the json reporter reads as the full run but for the mark', () => {
      const marked = new Set(
        all.json.testResults.flatMap((f) =>
          f.assertionResults
            .filter((t) => cachedMeta(t['meta']))
            .map((t) => t['fullName']),
        ),
      );
      expect(marked.size).toBe(18);
      expect(jsonView(all, marked)).toEqual(jsonView(first, marked));
    });

    it('with every test replayed: the junit reporter reads as the full run but for the tool annotation', () => {
      expect(withoutToolProperty(junitText(all))).toBe(junitText(first));
      expect(junitText(all).split(`<property name="${KEY}"`)).toHaveLength(19);
    });

    it('with some replayed: exactly the picked tests run, and the recording says which ran', async () => {
      const must = ['toBe', 'pair > c2', 'all replayed > r1'];
      const folder = join(dir, 'some');
      write(folder, first, (_spec, name) => !must.includes(name));
      const some = await run(dir, folder);
      expect(runOf(some.log)).toEqual(
        sorted([
          ...['toBe', 'c1', 'c2', 'r1'].flatMap((n) => [
            `beforeEach ${n}`,
            `body ${n}`,
            `afterEach ${n}`,
          ]),
          ...HELPED,
        ]),
      );
      expect(some.states).toEqual(first.states);
      const ran = new Set([...must, 'pair > c1']);
      const recs = recordings(some);
      const cases = recs.get('cases.spec.ts')!;
      for (const [name, t] of Object.entries(cases.tests)) {
        const skippedBySource = name === 'skipped' || name === 'later~0';
        expect([name, t.window, t.skipped]).toEqual([
          name,
          ran.has(name),
          skippedBySource,
        ]);
      }
      expect(recs.get('made.spec.ts')!.tests['plain']).toMatchObject({
        window: false,
        skipped: false,
      });
      for (const a of some.plugin.arrivals) {
        const decided = JSON.parse(
          readFileSync(decisionPath(folder, a.project, a.moduleId), 'utf8'),
        ) as { places: Record<string, string> };
        const seen = a.recording!.collected.map((c) => ({
          path: c.path,
          line: c.line,
          column: c.column,
          skipped: c.run === 0,
        }));
        expect(names(seen, decided.places).map((n) => n.id)).toEqual(
          recs.get(a.key)!.order,
        );
      }
    });

    it.each([
      [
        'of another format',
        (folder: string) =>
          write(folder, first, () => true, DECISION_FORMAT + 1),
      ],
      [
        'that is not JSON',
        (folder: string) => {
          write(folder, first, () => true);
          for (const a of first.plugin.arrivals)
            writeFileSync(
              decisionPath(folder, a.project, a.moduleId),
              '{ not json',
            );
        },
      ],
    ])('runs everything with a decision file %s', async (kind, make) => {
      const folder = join(dir, kind.replaceAll(' ', '-'));
      make(folder);
      const again = await run(dir, folder);
      expect(sorted(again.log)).toEqual(sorted(first.log));
      expect(again.states).toEqual(first.states);
    });

    it.each([
      ['forks, isolate: false', { isolate: false }],
      ['threads', { pool: 'threads' }],
      ['threads, isolate: false', { pool: 'threads', isolate: false }],
    ] as const)('picks and replays the same under %s', async (_how, test) => {
      const other = await run(dir, allFolder(), test);
      expect(sorted(other.log)).toEqual(sorted(all.log));
      expect(other.states).toEqual(all.states);
      const marked = new Set(
        other.json.testResults.flatMap((f) =>
          f.assertionResults
            .filter((t) => cachedMeta(t['meta']))
            .map((t) => t['fullName']),
        ),
      );
      expect(marked.size).toBe(18);
      expect(jsonView(other, marked)).toEqual(jsonView(all, marked));
      expect(junitText(other)).toBe(junitText(all));
    });
  },
);

describe('annotations of a replayed test', { timeout: 120_000 }, () => {
  it('gives back the stored annotations and adds the tool own; verbose, tap and junit read as the full run but for it', async () => {
    const d = project({
      'ann.spec.ts': [
        "import { it } from 'vitest';",
        "it('noted', async ({ annotate }) => { await annotate('first note'); await annotate('a warning', 'warning'); });",
        "it('plain', () => {});",
        '',
      ].join('\n'),
    });
    const reps = ['verbose', 'tap', 'json', 'junit'];
    const full = await run(d, join(d, 'none'), {}, reps);
    write(join(d, 'all'), full, () => true);
    const replayed = await run(d, join(d, 'all'), {}, reps);
    const annotations = (o: Outcome) =>
      Object.fromEntries(
        o.result.testModules.flatMap((m) =>
          [...m.children.allTests()].map((t) => [
            t.name,
            t.annotations().map((a) => [a.type, a.message, a.location?.line]),
          ]),
        ),
      );
    const tool = [KEY, CACHED_NOTE, undefined];
    expect(annotations(replayed)).toEqual({
      noted: [['notice', 'first note', 2], ['warning', 'a warning', 2], tool],
      plain: [tool],
    });
    expect(annotations(full)).toEqual({
      noted: [
        ['notice', 'first note', 2],
        ['warning', 'a warning', 2],
      ],
      plain: [],
    });
    expect(withoutTool(textOf(replayed))).toBe(textOf(full));
    expect(withoutToolProperty(junitText(replayed))).toBe(junitText(full));
  });
});
