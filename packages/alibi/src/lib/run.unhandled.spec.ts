import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Writable } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import { describe, expect, it } from 'vitest';
import { createVitest } from 'vitest/node';
import type { InlineConfig, JsonTestResults, Vitest } from 'vitest/node';
import { alibi } from './plugin';
import { Session } from './run';
import { Store, storeDir } from './store';

const MODULES = resolve(import.meta.dirname, '../../../../node_modules');

type Files = Record<string, string>;

function project(files: Files): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-unhandled-')));
  mkdirSync(join(dir, 'node_modules'));
  for (const name of readdirSync(MODULES))
    if (!name.startsWith('.') || name === '.bin' || name === '.pnpm')
      symlinkSync(join(MODULES, name), join(dir, 'node_modules', name));
  for (const [path, text] of Object.entries({
    'package.json': '{ "type": "module" }\n',
    ...files,
  })) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

const edit = (dir: string, path: string, from: string, to: string) => {
  const text = readFileSync(join(dir, path), 'utf8');
  if (!text.includes(from)) throw new Error(`${path} holds no ${from}`);
  writeFileSync(join(dir, path), text.replace(from, to));
};

type Out = {
  code: number | string | undefined;
  out: string;
  ran: string[];
  tests: Record<string, string>;
  totals: Record<string, number | boolean>;
  junit: string[];
  printed: string[];
  errors: string[];
  vitest: Vitest;
};

let runs = 0;

async function go(
  dir: string,
  o: { plugin?: boolean; test?: InlineConfig; record?: boolean } = {},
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
  const xml = join(dir, `.r${n}.xml`);
  const loads = `${dir}.loads.txt`;
  writeFileSync(loads, '');
  const exitCode = process.exitCode;
  process.exitCode = undefined;
  if (o.record !== true) process.env['ALIBI_K_GROW'] = '1';
  process.env['ALIBI_K_ARM'] =
    o.record === true ? `${dir}.unarmed` : `${dir}.arm`;
  process.env['LOADS'] = loads;
  const v = await createVitest(
    {
      root: dir,
      config: false,
      watch: false,
      reporters: ['default', 'json', 'junit'],
      outputFile: { json, junit: xml },
    },
    {
      plugins: o.plugin === false ? [] : [alibi()],
      cacheDir: join(dir, `.vite${n}`),
      logLevel: 'silent',
      test: {
        include: ['**/*.spec.ts'],
        fsModuleCache: false,
        maxWorkers: 2,
        ...o.test,
      },
    },
    { stdout: sink, stderr: sink },
  );
  let code: Out['code'];
  try {
    await v.start([]);
  } finally {
    await v.close();
    code = process.exitCode;
    process.exitCode = exitCode;
    delete process.env['ALIBI_K_GROW'];
    delete process.env['ALIBI_K_ARM'];
    delete process.env['LOADS'];
  }
  const report = JSON.parse(readFileSync(json, 'utf8')) as JsonTestResults;
  const tests: Record<string, string> = {};
  for (const f of report.testResults) {
    const file = f.name.slice(dir.length + 1);
    tests[`${file} (file)`] = `${f.status} ${f.message.split('\n')[0]}`;
    for (const a of f.assertionResults)
      tests[`${file} > ${a.fullName}`] =
        `${a.status} ${(a.failureMessages ?? []).map((m) => m.split('\n')[0]).join(' | ')}`;
  }
  const { numTotalTests, numPassedTests, numFailedTests } = report;
  const { numPendingTests, success } = report;
  const lines = out.split('\n').map((l) =>
    stripVTControlCharacters(l)
      .replace(/ \d+(\.\d+)?m?s\b/g, '')
      .replace(/(\.spec\.ts):\d+ >/, '$1 >')
      .trimEnd(),
  );
  const xmlText = existsSync(xml) ? readFileSync(xml, 'utf8') : '';
  return {
    code,
    out,
    ran: readFileSync(loads, 'utf8')
      .split('\n')
      .filter((l) => l.startsWith('ran '))
      .sort(),
    tests,
    totals: {
      numTotalTests,
      numPassedTests,
      numFailedTests,
      numPendingTests,
      success,
    },
    junit: [
      ...xmlText.matchAll(
        /<testsuites? name="([^"]*)"[^>]* tests="(\d+)" failures="(\d+)" errors="(\d+)"|<testcase classname="([^"]*)" name="([^"]*)"|<(failure|error|skipped)(?: message="([^"]*)")?/g,
      ),
    ].map((m) => m.slice(1).filter(Boolean).join(' ')),
    printed: lines
      .filter((l) => /^\s*(Test Files|Tests|Errors|FAIL|×|✓|↓)/.test(l))
      .sort(),
    errors: lines.filter((l) =>
      /^(Vitest caught|⎯+ Unhandled|Error: |This error originated|The last test)/.test(
        l,
      ),
    ),
    vitest: v,
  };
}

const view = (o: Out) => ({
  code: o.code,
  tests: o.tests,
  totals: o.totals,
  junit: o.junit,
  printed: o.printed,
  errors: o.errors,
});

/** A run with the tool and a plain run of the same files: what the default, json and junit reporters said, the exit code. */
async function both(dir: string, test?: InlineConfig) {
  const tool = await go(dir, { test });
  const plain = await go(dir, { plugin: false, test });
  expect(view(tool), tool.out).toEqual(view(plain));
  return { tool, plain, replaced: Session.of(tool.vitest).replaced };
}

const LIB = (fire: string) =>
  [
    "import { existsSync, readFileSync, writeFileSync } from 'node:fs';",
    'void readFileSync;',
    "const arm = () => process.env['ALIBI_K_ARM']!;",
    'void existsSync;',
    'void writeFileSync;',
    'void arm;',
    'export function one() { return 1; }',
    'export function extra() { return 2; }',
    "export function helper() { if (process.env['ALIBI_K_GROW']) extra(); }",
    `export function fire() { ${fire} }`,
    '',
  ].join('\n');

const SPEC = (n: string, head = '') =>
  [
    "import { appendFileSync } from 'node:fs';",
    "import { beforeAll, expect, it } from 'vitest';",
    `import { fire, helper, one } from './${n}lib';`,
    "const log = (s: string) => appendFileSync(process.env['LOADS']!, `${s}\\n`);",
    'void beforeAll;',
    'void fire;',
    head,
    'helper();',
    `it('${n} one', () => { log('ran ${n} one'); expect(one()).toBe(1); });`,
    `it('${n} bad', () => { log('ran ${n} bad'); expect(one()).toBe(2); });`,
    `it('${n} other', () => { log('ran ${n} other'); expect(1).toBe(1); });`,
    `it('${n} last', () => { log('ran ${n} last'); expect(1).toBe(1); });`,
    '',
  ].join('\n');

const ALWAYS = "void Promise.reject(new Error('broken'));";
const FIRST_ONLY =
  "if (!existsSync(arm())) { writeFileSync(arm(), ''); void Promise.reject(new Error('once')); }";
const AFTER_FIRST =
  "if (!existsSync(arm())) writeFileSync(arm(), String(process.pid)); else if (readFileSync(arm(), 'utf8') !== String(process.pid)) void Promise.reject(new Error('armed'));";

/** One file recorded; `one` edited to call `fire`, so the two tests that read it run in part; the guard `grew` trips. */
async function tripped(fire: string, n = 'k', head = '') {
  const dir = project({
    [`${n}lib.ts`]: LIB(fire),
    [`${n}.spec.ts`]: SPEC(n, head),
  });
  await go(dir, { record: true });
  const before = new Store(storeDir(dir)).entry('', `${n}.spec.ts`);
  expect(before).toBeDefined();
  edit(dir, `${n}lib.ts`, 'one() { return 1; }', 'one() { fire(); return 1; }');
  return { dir, before };
}

describe(
  'a file that runs again in full after a guard tripped, where a run raises an error outside its tests',
  { timeout: 120_000 },
  () => {
    it('both runs raise: the full run is the report, its errors are the run errors, nothing is kept', async () => {
      const { dir, before } = await tripped(ALWAYS);
      const { tool, replaced } = await both(dir);
      expect(replaced.map((r) => [r.key, r.guard])).toEqual([
        ['k.spec.ts', 'grew'],
      ]);
      expect(tool.code).toBe(1);
      expect(tool.tests['k.spec.ts > k one']).toBe('passed ');
      expect(tool.errors.filter((l) => l === 'Error: broken')).toHaveLength(2);
      expect(tool.out).not.toContain('could not run again in full');
      expect(new Store(storeDir(dir)).entry('', 'k.spec.ts')).toEqual(before);
      const next = await both(dir);
      expect(next.replaced.map((r) => r.guard)).toEqual(['grew']);
    });

    it('only the run in part raises: its errors go with its report, and the run has none', async () => {
      const { dir } = await tripped(FIRST_ONLY);
      const { tool, replaced } = await both(dir);
      expect(replaced.map((r) => r.guard)).toEqual(['grew']);
      expect(tool.errors).toEqual([]);
      expect(tool.ran).toContain('ran k other');
      const next = await both(dir);
      expect(next.tool.errors).toEqual([]);
    });

    it('only the full run raises: its errors are the run errors', async () => {
      const { dir } = await tripped(AFTER_FIRST);
      const { tool, replaced } = await both(dir);
      expect(replaced.map((r) => r.guard)).toEqual(['grew']);
      expect(tool.errors.filter((l) => l === 'Error: armed')).toHaveLength(2);
      expect(tool.code).toBe(1);
      await both(dir);
    });

    it('the full run fails in a beforeAll: the file fails as in a plain run', async () => {
      const head =
        "import { existsSync, writeFileSync } from 'node:fs';\nbeforeAll(() => { const arm = process.env['ALIBI_K_ARM']!; if (existsSync(arm)) throw new Error('setup'); writeFileSync(arm, ''); });";
      const { dir } = await tripped('return;', 'k', head);
      const { tool, replaced } = await both(dir);
      expect(replaced.map((r) => r.guard)).toEqual(['grew']);
      expect(tool.tests['k.spec.ts (file)']).toContain('failed');
      expect(tool.code).toBe(1);
      await both(dir);
    });

    it('two files trip at once, one of them raises in both runs: each is reported as its full run', async () => {
      const dir = project({
        'alib.ts': LIB(ALWAYS),
        'a.spec.ts': SPEC('a'),
        'blib.ts': LIB('return;'),
        'b.spec.ts': SPEC('b'),
      });
      const test = { maxWorkers: 3 };
      await go(dir, { test, record: true });
      for (const n of ['a', 'b'])
        edit(
          dir,
          `${n}lib.ts`,
          'one() { return 1; }',
          'one() { fire(); return 1; }',
        );
      const { tool, replaced } = await both(dir, test);
      expect(replaced.map((r) => [r.key, r.guard]).sort()).toEqual([
        ['a.spec.ts', 'grew'],
        ['b.spec.ts', 'grew'],
      ]);
      expect(tool.errors.filter((l) => l === 'Error: broken')).toHaveLength(2);
      await both(dir, test);
    });
  },
);
