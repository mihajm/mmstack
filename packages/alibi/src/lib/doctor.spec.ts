import {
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
import { createVitest } from 'vitest/node';
import { DOCTOR_WORDS } from './doctor';
import { Store, storeDir } from './store';
import { main, type Io } from './why';

const MODULES = resolve(import.meta.dirname, '../../../../node_modules');
const PLUGIN = resolve(import.meta.dirname, 'plugin.ts');

type Files = Record<string, string>;

/** A project in a fresh folder with a real `node_modules` of links; `<LOG>` and `<COUNT>` are files beside it. */
function project(files: Files, plugin = true): { dir: string; log: string } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-doctor-')));
  mkdirSync(join(dir, 'node_modules'));
  for (const name of readdirSync(MODULES))
    if (!name.startsWith('.') || name === '.bin' || name === '.pnpm')
      symlinkSync(join(MODULES, name), join(dir, 'node_modules', name));
  const log = `${dir}.log`;
  writeFileSync(log, '');
  writeFileSync(`${dir}.count`, '0');
  const config = plugin
    ? `import { alibi } from ${JSON.stringify(PLUGIN)};\nexport default { plugins: [alibi()], test: { include: ['**/*.spec.ts'], fsModuleCache: false, maxWorkers: 2 } };\n`
    : "export default { test: { include: ['**/*.spec.ts'], fsModuleCache: false } };\n";
  const all: Files = {
    'package.json': '{ "type": "module" }\n',
    'vitest.config.mjs': config,
    ...files,
  };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(
      join(dir, path),
      text.replaceAll('<LOG>', log).replaceAll('<COUNT>', `${dir}.count`),
    );
  }
  return { dir, log };
}

const HEAD = `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';\nimport { expect, it } from 'vitest';\nimport { one, two } from './lib';\nconst log = (s: string) => appendFileSync('<LOG>', \`\${s}\\n\`);\nconst count = () => { const n = Number(readFileSync('<COUNT>', 'utf8')) + 1; writeFileSync('<COUNT>', String(n)); return n; };\n`;

const LIB =
  'export function one() { return 1; }\nexport function two() { return 2; }\n';

const spec = (...tests: string[]) => `${HEAD}${tests.join('\n')}\n`;

const PLAIN = [
  "it('a one', () => { log('a one'); expect(one()).toBe(1); });",
  "it('a two', () => { log('a two'); expect(two()).toBe(2); });",
  "it('a both', () => { log('a both'); expect(one() + two()).toBe(3); });",
];

async function run(dir: string) {
  const sink = new Writable({ write: (_c, _e, done) => done() });
  const code = process.exitCode;
  const v = await createVitest(
    'test',
    { root: dir, watch: false, run: true, reporters: [] },
    { logLevel: 'silent' },
    { stdout: sink, stderr: sink },
  );
  try {
    await v.start();
  } finally {
    await v.close();
    process.exitCode = code;
  }
}

async function cli(dir: string, ...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = { out: (l) => void out.push(l), err: (l) => void err.push(l) };
  const code = await main(argv, dir, io);
  return { code, out, err };
}

const entry = (dir: string, key = 'a.spec.ts') =>
  new Store(storeDir(dir)).entry('', key);

const ran = (log: string) =>
  readFileSync(log, 'utf8').split('\n').filter(Boolean);

describe('alibi doctor', { timeout: 120_000 }, () => {
  it('a clean file: three examinations pass, a flaky mark and a pin from before are gone, the record is reused', async () => {
    const { dir, log } = project({
      'lib.ts': LIB,
      'a.spec.ts': spec(...PLAIN),
    });
    await run(dir);
    const before = entry(dir)!;
    before.record.flaky = ['a two'];
    before.record.pinned = true;
    before.record.wholeFile = true;
    before.record.groups = [[...before.record.order]];
    delete before.record.tests['a two']!.result;
    new Store(storeDir(dir)).writeEntry('', 'a.spec.ts', before);
    writeFileSync(log, '');
    const got = await cli(dir, 'doctor', 'a.spec.ts');
    expect(got.code).toBe(0);
    expect(got.err).toEqual([]);
    expect(got.out).toHaveLength(5);
    expect(got.out[0]).toBe(
      'a.spec.ts: two full runs gave the same results and the same recordings',
    );
    expect(got.out[1]).toBe(
      'a.spec.ts: every test gave its full-run result alone with its group (3 runs)',
    );
    expect(got.out[2]).toMatch(
      /^a\.spec\.ts: a run in vitest's shuffled order, seed \d+, gave the file-order results$/,
    );
    expect(got.out[3]).toBe(
      '"a.spec.ts > a two" was marked flaky and gave one result in every run here: the mark is cleared',
    );
    expect(got.out[4]).toBe('a.spec.ts: record rebuilt, 3 tests');
    expect(ran(log)).toHaveLength(12);
    const rec = entry(dir)!.record;
    expect([rec.pinned, rec.flaky, rec.wholeFile, rec.groups]).toEqual([
      false,
      [],
      false,
      [],
    ]);
    expect(Object.values(rec.tests).map((t) => t.result?.state)).toEqual([
      'pass',
      'pass',
      'pass',
    ]);
    writeFileSync(log, '');
    expect((await cli(dir, 'why')).out).toEqual([
      'a.spec.ts: nothing to run, 3 cached',
    ]);
    await run(dir);
    expect(ran(log)).toEqual([]);
  });

  it('a recording that differs between two runs: the test and the kind of fact are said', async () => {
    const { dir } = project({
      'lib.ts': LIB,
      'a.spec.ts': spec(
        "it('clock', () => { log('clock'); if (count() % 2 === 1) one(); else two(); });",
        PLAIN[0]!,
      ),
    });
    const got = await cli(dir, 'doctor', 'a.spec.ts');
    expect(got.code).toBe(1);
    expect(got.out[0]).toMatch(
      /^a\.spec\.ts > clock: two full runs, two recordings: the functions it ran \(.*one.*, .*two.*\)$/,
    );
    expect(got.out).toHaveLength(5);
    expect(got.out[3]).toBe(
      `a.spec.ts: read ${dir}.count, outside the workspace, which alibi does not watch`,
    );
    expect(entry(dir)!.record.flaky).toEqual([]);
  });

  it('a test the run found flaky, which passes in every run of the examination: its mark is cleared and that is said', async () => {
    const { dir } = project({
      'lib.ts': LIB,
      'a.spec.ts': spec(
        "it('rare', () => { expect(count() % 10).not.toBe(1); });",
        PLAIN[0]!,
      ),
    });
    await run(dir);
    expect(entry(dir)!.record.flaky).toEqual(['rare']);
    const got = await cli(dir, 'doctor', 'a.spec.ts', '--seed', '1');
    expect(got.out.slice(-2)).toEqual([
      '"a.spec.ts > rare" was marked flaky and gave one result in every run here: the mark is cleared',
      'a.spec.ts: record rebuilt, 2 tests',
    ]);
    expect(entry(dir)!.record.flaky).toEqual([]);
  });

  it('a test marked flaky that gives two results again: still flaky, no line about a mark cleared', async () => {
    const { dir } = project({
      'lib.ts': LIB,
      'a.spec.ts': spec(
        "it('f', () => { expect(count() % 2).toBe(1); });",
        PLAIN[0]!,
      ),
    });
    await run(dir);
    const before = entry(dir)!;
    before.record.flaky = ['f'];
    new Store(storeDir(dir)).writeEntry('', 'a.spec.ts', before);
    writeFileSync(`${dir}.count`, '0');
    const got = await cli(dir, 'doctor', 'a.spec.ts', '--seed', '1');
    expect(got.out.some((l) => l.includes('the mark is cleared'))).toBe(false);
    expect(got.out.at(-1)).toBe('a.spec.ts: record rebuilt, 2 tests, 1 flaky');
  });

  it('a test marked flaky that gives another result alone with its group: its mark goes, but no line says it gave one result', async () => {
    const { dir } = project({
      'lib.ts': LIB,
      'a.spec.ts': spec(
        'const bag = new Set<number>();',
        "it('w', () => { bag.add(1); });",
        "it('r', () => { expect(bag.size).toBe(1); });",
      ),
    });
    await run(dir);
    const before = entry(dir)!;
    before.record.flaky = ['r'];
    new Store(storeDir(dir)).writeEntry('', 'a.spec.ts', before);
    const got = await cli(dir, 'doctor', 'a.spec.ts', '--seed', '1');
    expect(got.out.some((l) => l.includes('the mark is cleared'))).toBe(false);
    expect(got.out.at(-1)).toBe(
      'a.spec.ts: record rebuilt, 2 tests, pinned to whole-file mode',
    );
  });

  it('two results on the same inputs: the test is marked flaky and keeps no result', async () => {
    const { dir } = project({
      'lib.ts': LIB,
      'a.spec.ts': spec(
        "it('f', () => { log('f'); expect(count() % 2).toBe(1); });",
        PLAIN[0]!,
      ),
    });
    const got = await cli(dir, 'doctor', 'a.spec.ts');
    expect(got.code).toBe(1);
    expect(got.out[0]).toBe(
      'a.spec.ts > f: two full runs, two results (passed, then failed): marked flaky',
    );
    expect(got.out.at(-1)).toBe('a.spec.ts: record rebuilt, 2 tests, 1 flaky');
    const rec = entry(dir)!.record;
    expect(rec.flaky).toEqual(['f']);
    expect(rec.tests['f']!.result).toBeUndefined();
    expect(rec.tests['a one']!.result?.state).toBe('pass');
  });

  it('a test that passes in the file and fails alone with its group: named, and the file is pinned', async () => {
    const { dir } = project({
      'lib.ts': LIB,
      'a.spec.ts': spec(
        'const bag = new Set<number>();',
        "it('w', () => { log('w'); bag.add(1); });",
        "it('r', () => { log('r'); expect(bag.size).toBe(1); });",
        PLAIN[0]!,
      ),
    });
    const got = await cli(dir, 'doctor', 'a.spec.ts', '--seed', '1');
    expect(got.code).toBe(1);
    expect(got.out).toEqual([
      'a.spec.ts: two full runs gave the same results and the same recordings',
      'a.spec.ts > r: does not give its result when run alone with its group (passed in the file, failed alone): the file is pinned to whole-file mode',
      "a.spec.ts: a run in vitest's shuffled order, seed 1, gave the file-order results",
      'a.spec.ts: runs as a whole: a test does not give its result alone with its group',
      'a.spec.ts: record rebuilt, 3 tests, pinned to whole-file mode',
    ]);
    const rec = entry(dir)!.record;
    expect([rec.pinned, rec.wholeFile, rec.groups]).toEqual([
      true,
      true,
      [['w', 'r', 'a one']],
    ]);
  });

  it('a result that depends on order: the file is pinned to whole-file mode, so an edit that touches only another of its tests runs the whole file', async () => {
    const { dir, log } = project({
      'lib.ts': LIB,
      'a.spec.ts': spec(
        'const bag = new Set<number>();',
        "it('z0', () => { log('z0'); expect(bag.size).toBe(0); });",
        "it('w', () => { log('w'); bag.add(1); });",
        "it('other', () => { log('other'); expect(one()).toBe(1); });",
      ),
    });
    const got = await cli(dir, 'doctor', 'a.spec.ts', '--seed', '3');
    expect(got.code).toBe(1);
    expect(got.out).toEqual([
      'a.spec.ts: two full runs gave the same results and the same recordings',
      'a.spec.ts: every test gave its full-run result alone with its group (3 runs)',
      "a.spec.ts > z0: another result in vitest's shuffled order, seed 3 (passed in file order, failed shuffled)",
      '  to run that order again: alibi doctor a.spec.ts --seed 3',
      "a.spec.ts: runs as a whole: a test gives another result in vitest's shuffled order",
      'a.spec.ts: record rebuilt, 3 tests, pinned to whole-file mode',
    ]);
    const rec = entry(dir)!.record;
    expect([rec.pinned, rec.wholeFile, rec.flaky]).toEqual([true, true, []]);
    writeFileSync(
      join(dir, 'lib.ts'),
      LIB.replace('return 1;', 'return 0 + 1;'),
    );
    writeFileSync(log, '');
    await run(dir);
    expect(ran(log).sort()).toEqual(['other', 'w', 'z0']);
  });

  it('a result that depends on order: found by the shuffled run with its seed, and the same seed finds it again', async () => {
    const { dir } = project({
      'lib.ts': LIB,
      'a.spec.ts': spec(
        'const bag = new Set<number>();',
        "it('z0', () => { log('z0'); expect(bag.size).toBe(0); });",
        "it('w', () => { log('w'); bag.add(1); });",
      ),
    });
    const lines = [
      "a.spec.ts > z0: another result in vitest's shuffled order, seed 3 (passed in file order, failed shuffled)",
      '  to run that order again: alibi doctor a.spec.ts --seed 3',
    ];
    for (let i = 0; i < 2; i++) {
      const got = await cli(dir, 'doctor', 'a.spec.ts', '--seed', '3');
      expect(got.code).toBe(1);
      expect(got.out.slice(2, 4)).toEqual(lines);
      expect(entry(dir)!.record.pinned).toBe(true);
    }
    const plain = await cli(dir, 'doctor', 'a.spec.ts', '--seed', '1');
    expect(plain.code).toBe(0);
    expect(plain.out[2]).toBe(
      "a.spec.ts: a run in vitest's shuffled order, seed 1, gave the file-order results",
    );
  });

  it('a read of a file in the system temp folder: said once, with its path; the record does not hold it', async () => {
    const data = join(
      realpathSync(mkdtempSync(join(tmpdir(), 'alibi-doctor-data-'))),
      'data.txt',
    );
    writeFileSync(data, 'x');
    const { dir } = project({
      'lib.ts': LIB,
      'a.spec.ts': spec(
        `it('reads', () => { log('reads'); expect(readFileSync(${JSON.stringify(data)}, 'utf8')).toBe('x'); });`,
        PLAIN[0]!,
      ),
    });
    const got = await cli(dir, 'doctor', 'a.spec.ts', '--seed', '1');
    expect(got.code).toBe(1);
    expect(got.out).toEqual([
      'a.spec.ts: two full runs gave the same results and the same recordings',
      'a.spec.ts: every test gave its full-run result alone with its group (2 runs)',
      "a.spec.ts: a run in vitest's shuffled order, seed 1, gave the file-order results",
      `a.spec.ts: read ${data}, outside the workspace, which alibi does not watch`,
      'a.spec.ts: record rebuilt, 2 tests',
    ]);
    expect(JSON.stringify(entry(dir))).not.toContain('data.txt');
  });

  it('a module that hands the global object to a call: it could reach the mocker in a way alibi does not follow, and that is said', async () => {
    const { dir } = project({
      'lib.ts': LIB,
      'kit.ts':
        'export const handed = (f: (g: unknown) => unknown) => f(globalThis);\n',
      'a.spec.ts': spec(
        "import { handed } from './kit';",
        "it('hands', () => { log('hands'); expect(handed((g) => typeof g)).toBe('object'); });",
        PLAIN[0]!,
      ),
    });
    const got = await cli(dir, 'doctor', 'a.spec.ts', '--seed', '1');
    expect(got.code).toBe(1);
    expect(got.out).toEqual([
      'a.spec.ts: two full runs gave the same results and the same recordings',
      'a.spec.ts: every test gave its full-run result alone with its group (2 runs)',
      "a.spec.ts: a run in vitest's shuffled order, seed 1, gave the file-order results",
      "a.spec.ts: kit.ts could reach vitest's mocker in a way alibi does not follow",
      'a.spec.ts: record rebuilt, 2 tests',
    ]);
  });

  it('a spec file of a named project: every line starts with the project', async () => {
    const config = `import { alibi } from ${JSON.stringify(PLUGIN)};\nexport default { plugins: [alibi()], test: { fsModuleCache: false, maxWorkers: 2, projects: [{ extends: true, test: { name: 'p', include: ['**/*.spec.ts'] } }] } };\n`;
    const { dir } = project({
      'vitest.config.mjs': config,
      'lib.ts': LIB,
      'a.spec.ts': spec(
        'const bag = new Set<number>();',
        "it('z0', () => { log('z0'); expect(bag.size).toBe(0); });",
        "it('w', () => { log('w'); bag.add(1); });",
      ),
    });
    const got = await cli(dir, 'doctor', 'a.spec.ts', '--seed', '3');
    expect(got.code).toBe(1);
    expect(got.out).toEqual([
      '|p| a.spec.ts: two full runs gave the same results and the same recordings',
      '|p| a.spec.ts: every test gave its full-run result alone with its group (2 runs)',
      "|p| a.spec.ts > z0: another result in vitest's shuffled order, seed 3 (passed in file order, failed shuffled)",
      '  to run that order again: alibi doctor a.spec.ts --seed 3',
      "|p| a.spec.ts: runs as a whole: a test gives another result in vitest's shuffled order",
      '|p| a.spec.ts: record rebuilt, 2 tests, pinned to whole-file mode',
    ]);
    expect(
      new Store(storeDir(dir)).entry('p', 'a.spec.ts')!.record.pinned,
    ).toBe(true);
  });

  it('a file that exists and that no project of the config runs: says so, exit 1, with the plugin or without', async () => {
    const files = {
      'lib.ts': LIB,
      'a.spec.ts': spec(...PLAIN),
      'other/c.check.ts': spec(...PLAIN),
    };
    const said = (f: string) =>
      `alibi: no vitest config here runs ${f}. If a build tool runs its tests, add its addon to alibi.config.ts`;
    for (const plugin of [true, false]) {
      const { dir } = project(files, plugin);
      for (const asked of ['other/c.check.ts', 'lib.ts'])
        expect(await cli(dir, 'doctor', asked)).toEqual({
          code: 1,
          out: [],
          err: [said(asked)],
        });
    }
  });

  it('a file that a project without the plugin runs, beside a project with it: not a spec file of a project that uses alibi', async () => {
    const { dir } = project({
      'lib.ts': LIB,
      'a.spec.ts': spec(...PLAIN),
      'b/b.spec.ts': spec(...PLAIN).replace('./lib', '../lib'),
      'vitest.config.mjs': `import { alibi } from ${JSON.stringify(PLUGIN)};\nexport default { test: { fsModuleCache: false, projects: [{ plugins: [alibi()], test: { name: 'p', include: ['a.spec.ts'] } }, { test: { name: 'q', include: ['b/*.spec.ts'] } }] } };\n`,
    });
    expect(await cli(dir, 'doctor', 'b/b.spec.ts')).toEqual({
      code: 1,
      out: [],
      err: [
        'alibi: b/b.spec.ts is not a spec file of a project that uses alibi',
      ],
    });
  });

  it('a path that does not exist, a project without the plugin, a bad call: exit 1 and one line', async () => {
    const { dir } = project({ 'lib.ts': LIB, 'a.spec.ts': spec(...PLAIN) });
    expect(await cli(dir, 'doctor', 'nope.spec.ts')).toEqual({
      code: 1,
      out: [],
      err: [DOCTOR_WORDS.missing('nope.spec.ts')],
    });
    for (const argv of [
      [],
      ['a.spec.ts', '--seed', 'x'],
      ['a.spec.ts', 'lib.ts'],
    ])
      expect(await cli(dir, 'doctor', ...argv)).toEqual({
        code: 1,
        out: [],
        err: [DOCTOR_WORDS.usage],
      });
    const bare = project({ 'lib.ts': LIB, 'a.spec.ts': spec(...PLAIN) }, false);
    expect(await cli(bare.dir, 'doctor', 'a.spec.ts')).toEqual({
      code: 1,
      out: [],
      err: ['alibi: no project of this vitest config uses the alibi plugin'],
    });
  });
});
