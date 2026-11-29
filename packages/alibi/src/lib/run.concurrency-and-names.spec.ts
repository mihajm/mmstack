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
import { describe, expect, it } from 'vitest';
import { createVitest } from 'vitest/node';
import type { InlineConfig, JsonTestResults } from 'vitest/node';
import { alibi } from './plugin';

const MODULES = resolve(import.meta.dirname, '../../../../node_modules');

type Files = Record<string, string>;

function project(files: Files): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-names-')));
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

const HEAD = [
  "import { appendFileSync } from 'node:fs';",
  "import { describe, expect, it, test } from 'vitest';",
  "const log = (s: string) => appendFileSync(process.env['LOADS']!, `${s}\\n`);",
  'void log; void describe; void expect; void it; void test;',
].join('\n');

type Out = {
  code: number | string | undefined;
  /** Every test as vitest reported it, in file order: its suites and title, its state, its first error line. */
  results: string[];
  /** The run log of the tests' own bodies. */
  log: string[];
  cached: number;
};

async function go(
  dir: string,
  plugin: boolean,
  test: InlineConfig = {},
): Promise<Out> {
  const sink = new Writable({
    write(_chunk, _e, done) {
      done();
    },
  });
  const json = join(dir, '.r.json');
  const loads = `${dir}.loads.txt`;
  writeFileSync(loads, '');
  rmSync(json, { force: true });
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
      plugins: plugin ? [alibi()] : [],
      cacheDir: join(dir, '.vite'),
      logLevel: 'silent',
      test: {
        include: ['**/*.spec.ts'],
        fsModuleCache: false,
        maxWorkers: 1,
        env: { LOADS: loads },
        ...test,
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
  const results: string[] = [];
  let cached = 0;
  if (existsSync(json)) {
    const r = JSON.parse(readFileSync(json, 'utf8')) as JsonTestResults;
    for (const f of [...r.testResults].sort((a, b) =>
      a.name.localeCompare(b.name),
    ))
      for (const a of f.assertionResults) {
        const first = (a.failureMessages ?? [])
          .map((m) => m.split('\n')[0])
          .join(' | ');
        results.push(
          `${f.name.slice(dir.length + 1)} :: ${[...a.ancestorTitles, a.title].join(' / ')} :: ${a.status}${first ? ` ${first}` : ''}`,
        );
        const meta = a.meta as { alibi?: { cached?: boolean } } | undefined;
        if (meta?.alibi?.cached === true) cached++;
      }
  }
  return {
    code,
    results,
    log: readFileSync(loads, 'utf8').split('\n').filter(Boolean),
    cached,
  };
}

/**
 * The tool records, sees the tree unchanged, then the edit: after each of
 * these the cached run equals plain vitest's run of the same tree, test by
 * test. Returns the runs after the edit for what a case asserts beyond that.
 */
async function held(
  dir: string,
  change: (dir: string) => void,
  test: InlineConfig = {},
) {
  const before = await go(dir, false, test);
  const recorded = await go(dir, true, test);
  expect(recorded.results).toEqual(before.results);
  const unchanged = await go(dir, true, test);
  expect(unchanged.results).toEqual(before.results);
  change(dir);
  const cached = await go(dir, true, test);
  const plain = await go(dir, false, test);
  appendFileSync(
    `${dir}.runs.txt`,
    JSON.stringify({ before, recorded, unchanged, cached, plain }, null, 1),
  );
  expect(plain.results).not.toEqual(before.results);
  expect(cached.results).toEqual(plain.results);
  return { before, unchanged, cached, plain };
}

const CONCURRENT_LIB = [
  'export const box = { v: 0 };',
  'const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));',
  'export async function inner() {',
  '  await wait(5);',
  '  box.v = 1;',
  '}',
  'export async function only() {',
  '  await inner();',
  '}',
  '',
].join('\n');

const concurrentSpec = (form: 'tests' | 'suite') => {
  const reg = form === 'tests' ? 'test.concurrent' : 'test';
  const body = [
    `${reg}('a', async () => { log('start a'); await only(); log('end a'); expect(box.v).toBe(1); });`,
    `${reg}('b', async () => { log('start b'); await new Promise((r) => setTimeout(r, 30)); log('end b'); expect(box.v).toBe(1); });`,
  ].join('\n');
  return [
    HEAD,
    "import { box, only } from './lib';",
    form === 'suite' ? `describe.concurrent('c', () => {\n${body}\n});` : body,
    '',
  ].join('\n');
};

describe('concurrent tests: what runs while two windows are open counts for both', () => {
  for (const form of ['tests', 'suite'] as const)
    for (const maxConcurrency of [1, 3])
      it(`${form === 'tests' ? 'two concurrent tests' : 'a concurrent suite'}, maxConcurrency ${maxConcurrency}, an await inside a nested call: after an edit of the function only one test calls, the cached run equals a full run`, async () => {
        const dir = project({
          'lib.ts': CONCURRENT_LIB,
          'c.spec.ts': concurrentSpec(form),
        });
        const { before, cached } = await held(
          dir,
          (d) => edit(d, 'lib.ts', 'box.v = 1;', 'box.v = 2;'),
          { maxConcurrency },
        );
        const order = before.log.filter((l) => /^(start|end) /.test(l));
        expect(order).toEqual(
          maxConcurrency === 1
            ? ['start a', 'end a', 'start b', 'end b']
            : ['start a', 'start b', 'end a', 'end b'],
        );
        expect(cached.log.filter((l) => l.startsWith('start '))).toEqual([
          'start a',
          'start b',
          'start a',
          'start b',
        ]);
      });
});

const lib = (n: number) =>
  `${Array.from({ length: n }, (_, i) => `export const x${i} = ${i};`).join('\n')}\n`;

describe('names that vitest gives two tests alike', () => {
  it('test(1) beside test("1"): the same name; after an edit of what one reads, the cached run equals a full run', async () => {
    const dir = project({
      'lib.ts': lib(2),
      'n.spec.ts': [
        HEAD,
        "import { x0, x1 } from './lib';",
        "test(1, () => { log('ran number'); expect(x0).toBe(0); });",
        "test('1', () => { log('ran string'); expect(x1).toBe(1); });",
        '',
      ].join('\n'),
    });
    const { before, cached } = await held(dir, (d) =>
      edit(d, 'lib.ts', 'x1 = 1', 'x1 = 5'),
    );
    expect(before.results).toEqual([
      'n.spec.ts :: 1 :: passed',
      'n.spec.ts :: 1 :: passed',
    ]);
    expect(cached.log).toEqual(['ran string', 'ran string']);
  });

  it('a name holding " > " beside a nested suite of the same full name: a move of one below the other, the cached run equals a full run', async () => {
    const dir = project({
      'lib.ts': lib(2),
      'g.spec.ts': [
        HEAD,
        "import { x0, x1 } from './lib';",
        "test('d > t', () => { log('ran plain'); expect(x0).toBe(0); });",
        "describe('d', () => { test('t', () => { log('ran nested'); expect(x1).toBe(2); }); });",
        '',
      ].join('\n'),
    });
    await held(dir, (d) => {
      const text = readFileSync(join(d, 'g.spec.ts'), 'utf8');
      const plain =
        "test('d > t', () => { log('ran plain'); expect(x0).toBe(0); });\n";
      writeFileSync(join(d, 'g.spec.ts'), `${text.replace(plain, '')}${plain}`);
    });
  });

  it('an each row beside a plain test of the same name: a move, the cached run equals a full run', async () => {
    const dir = project({
      'lib.ts': lib(2),
      'e.spec.ts': [
        HEAD,
        "import { x0, x1 } from './lib';",
        "test.each([1])('t %i', (n) => { log('ran row'); expect(x0 + n).toBe(1); });",
        "test('t 1', () => { log('ran plain'); expect(x1).toBe(2); });",
        '',
      ].join('\n'),
    });
    const { before } = await held(dir, (d) => {
      const text = readFileSync(join(d, 'e.spec.ts'), 'utf8');
      const row =
        "test.each([1])('t %i', (n) => { log('ran row'); expect(x0 + n).toBe(1); });\n";
      writeFileSync(join(d, 'e.spec.ts'), `${text.replace(row, '')}${row}`);
    });
    expect(before.results.map((r) => r.split(' :: ')[1])).toEqual([
      't 1',
      't 1',
    ]);
  });

  const three = [
    HEAD,
    "import { x0, x1, x2 } from './lib';",
    "test('same', () => { log('ran A'); expect(x0).toBe(0); });",
    "test('same', () => { log('ran B'); expect(x1).toBe(9); });",
    "test('same', () => { log('ran C'); expect(x2).toBe(2); });",
    '',
  ].join('\n');

  it('a rename that renumbers equal names nobody touched: the cached run equals a full run', async () => {
    const dir = project({ 'lib.ts': lib(3), 's.spec.ts': three });
    await held(dir, (d) =>
      edit(
        d,
        's.spec.ts',
        "test('same', () => { log('ran A')",
        "test('other', () => { log('ran A')",
      ),
    );
  });

  it('a move that renumbers equal names nobody touched: the cached run equals a full run', async () => {
    const dir = project({ 'lib.ts': lib(3), 's.spec.ts': three });
    await held(dir, (d) => {
      const text = readFileSync(join(d, 's.spec.ts'), 'utf8');
      const a = "test('same', () => { log('ran A'); expect(x0).toBe(0); });\n";
      const c = "test('same', () => { log('ran C'); expect(x2).toBe(2); });\n";
      writeFileSync(
        join(d, 's.spec.ts'),
        text.replace(a, '').replace(c, `${c}${a}`),
      );
    });
  });
});

describe('a suite whose identity depends on the task tree', () => {
  it('two suites of one name in one file: after an edit of what the second reads, the cached run equals a full run', async () => {
    const dir = project({
      'lib.ts': lib(2),
      'd.spec.ts': [
        HEAD,
        "import { x0, x1 } from './lib';",
        "describe('s', () => { test('a', () => { log('ran first'); expect(x0).toBe(0); }); });",
        "describe('s', () => { test('a', () => { log('ran second'); expect(x1).toBe(1); }); });",
        '',
      ].join('\n'),
    });
    await held(dir, (d) => edit(d, 'lib.ts', 'x1 = 1', 'x1 = 4'));
  });

  it('two suites of one name in one file: a swap of the two, the cached run equals a full run', async () => {
    const first =
      "describe('s', () => { test('a', () => { log('ran first'); expect(x0).toBe(0); }); });\n";
    const second =
      "describe('s', () => { test('a', () => { log('ran second'); expect(x1).toBe(7); }); });\n";
    const dir = project({
      'lib.ts': lib(2),
      'd.spec.ts': `${HEAD}\nimport { x0, x1 } from './lib';\n${first}${second}`,
    });
    await held(dir, (d) => {
      const text = readFileSync(join(d, 'd.spec.ts'), 'utf8');
      writeFileSync(
        join(d, 'd.spec.ts'),
        text.replace(`${first}${second}`, `${second}${first}`),
      );
    });
  });

  it('a suite a helper makes: after an edit of what its test reads, the cached run equals a full run', async () => {
    const dir = project({
      'lib.ts': lib(2),
      'h.spec.ts': [
        HEAD,
        "import { x0, x1 } from './lib';",
        'const suite = (name: string, body: () => void) => describe(name, body);',
        "suite('h', () => { test('a', () => { log('ran helper'); expect(x0).toBe(0); }); });",
        "test('b', () => { log('ran plain'); expect(x1).toBe(1); });",
        '',
      ].join('\n'),
    });
    await held(dir, (d) => edit(d, 'lib.ts', 'x0 = 0', 'x0 = 3'));
  });
});
