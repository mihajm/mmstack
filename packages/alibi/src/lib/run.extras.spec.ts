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
import type { JsonTestResults } from 'vitest/node';
import { createVitest } from 'vitest/node';
import { main, type Io } from './why';

const MODULES = resolve(import.meta.dirname, '../../../../node_modules');
const PLUGIN = resolve(import.meta.dirname, 'plugin.ts');

type Files = Record<string, string>;

const config = (plugin: boolean, test = '', options = '') =>
  [
    plugin ? `import { alibi } from ${JSON.stringify(PLUGIN)};` : '',
    `export default { ${plugin ? `plugins: [alibi(${options})], ` : ''}test: { include: ['**/*.spec.ts'], fsModuleCache: false, maxWorkers: 2${test} } };`,
    '',
  ].join('\n');

type Project = { dir: string; log: string; root: string };

/**
 * A project in a fresh folder with a real `node_modules` of links, a config that uses the tool and one that does
 * not; `root` is the folder vitest runs in, below the one that holds the configs.
 */
function project(files: Files, test = '', root = '', options = ''): Project {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-extras-')));
  mkdirSync(join(dir, 'node_modules'));
  for (const name of readdirSync(MODULES))
    if (!name.startsWith('.') || name === '.bin' || name === '.pnpm')
      symlinkSync(join(MODULES, name), join(dir, 'node_modules', name));
  const log = `${dir}.log`;
  writeFileSync(log, '');
  const all: Files = {
    'package.json': '{ "type": "module" }\n',
    'vitest.config.mjs': config(true, test, options),
    'plain.config.mjs': config(false, test),
    ...files,
  };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text.replaceAll('<LOG>', log));
  }
  return { dir, log, root: join(dir, root) };
}

const edit = (dir: string, path: string, from: string, to: string) => {
  const text = readFileSync(join(dir, path), 'utf8');
  if (!text.includes(from)) throw new Error(`${path} holds no ${from}`);
  writeFileSync(join(dir, path), text.replace(from, to));
};

const LOG = `import { appendFileSync } from 'node:fs';\nconst log = (s: string) => appendFileSync('<LOG>', \`\${s}\\n\`);\n`;

type Out = {
  code: number | string | undefined;
  /** The default reporter's output, colors taken out. */
  out: string;
  /** What the project's code logged: loads, test bodies, steps. */
  log: string[];
  /** Per test: its state and what it printed, from the json and the junit file. */
  tests: Record<string, string>;
  junit: string;
  /** What `start` rejected with. */
  error?: string;
};

let runs = 0;

/** A run of the project with the tool (its own config) or without it: default, json and junit reporters. */
async function run(
  p: Project,
  o: { plain?: boolean; reporters?: string[]; env?: Files } = {},
): Promise<Out> {
  const n = ++runs;
  let out = '';
  const sink = new Writable({
    write(chunk, _e, done) {
      out += String(chunk);
      done();
    },
  });
  writeFileSync(p.log, '');
  const json = join(p.dir, `.r${n}.json`);
  const xml = join(p.dir, `.r${n}.xml`);
  const code = process.exitCode;
  process.exitCode = undefined;
  for (const [k, v] of Object.entries(o.env ?? {})) process.env[k] = v;
  let got: Out['code'];
  let error: string | undefined;
  try {
    const v = await createVitest(
      'test',
      {
        root: p.root,
        config: join(p.dir, o.plain ? 'plain.config.mjs' : 'vitest.config.mjs'),
        watch: false,
        run: true,
        reporters: [...(o.reporters ?? ['default']), 'json', 'junit'],
        outputFile: { json, junit: xml },
      },
      { logLevel: 'silent' },
      { stdout: sink, stderr: sink },
    );
    try {
      await v.start();
    } catch (e) {
      error =
        e instanceof Error ? `${e.message} | ${String(e.cause)}` : String(e);
    } finally {
      await v.close();
    }
  } finally {
    got = process.exitCode;
    process.exitCode = code;
    for (const k of Object.keys(o.env ?? {})) delete process.env[k];
  }
  const junit = existsSync(xml) ? readFileSync(xml, 'utf8') : '';
  return {
    code: got,
    out: stripVTControlCharacters(out),
    log: readFileSync(p.log, 'utf8').split('\n').filter(Boolean),
    tests: existsSync(json) ? testsOf(p.dir, json, junit) : {},
    junit,
    ...(error === undefined ? {} : { error }),
  };
}

function testsOf(dir: string, json: string, junit: string) {
  const report = JSON.parse(readFileSync(json, 'utf8')) as JsonTestResults;
  const out: Record<string, string> = {};
  for (const f of report.testResults)
    for (const a of f.assertionResults) {
      const file = f.name.slice(dir.length + 1);
      const said = new RegExp(
        `<testcase classname="${file}" name="${a.fullName}"[^>]*>([\\s\\S]*?)</testcase>`,
      )
        .exec(junit)?.[1]
        ?.match(/<system-(out|err)>[\s\S]*?<\/system-\1>/g);
      out[`${file} > ${a.fullName}`] = [a.status, ...(said ?? [])].join(' ');
    }
  return out;
}

/** The command in process: its exit code and the lines it printed. */
async function cli(dir: string, ...argv: string[]) {
  const out: string[] = [];
  const io: Io = { out: (l) => void out.push(l), err: (l) => void out.push(l) };
  return { code: await main(argv, dir, io), out };
}

/** A run with the tool, then without it: the same results and exit code. */
async function both(p: Project, o = {}) {
  const tool = await run(p, o);
  const plain = await run(p, { ...o, plain: true });
  expect([tool.code, tool.tests]).toEqual([plain.code, plain.tests]);
  return tool;
}

const lines = (o: Out, start: string) =>
  o.out.split('\n').filter((l) => l.startsWith(start));

const ran = (o: Out) =>
  o.log
    .filter((l) => l.startsWith('ran '))
    .map((l) => l.slice(4))
    .sort();

describe('changes no test covers', { timeout: 120_000 }, () => {
  const files = (): Files => ({
    'lib.ts':
      'export function one() { return 1; }\nexport function unused() { return 9; }\n',
    'a.spec.ts': `${LOG}import { expect, it } from 'vitest';\nimport { one } from './lib';\nit('a one', () => { log('ran a one'); expect(one()).toBe(1); });\nit('a two', () => { log('ran a two'); expect(2).toBe(2); });\n`,
  });
  const SAID = 'you changed `lib.ts#unused`; no test executes it';
  const said = (o: Out) => lines(o, 'you changed');

  it('is said once, after the run, and by alibi why before it; never on the first run or on the next', async () => {
    const p = project(files());
    expect(said(await both(p))).toEqual([]);
    expect(said(await both(p))).toEqual([]);
    edit(p.dir, 'lib.ts', 'return 9;', 'return 10;');
    expect((await cli(p.dir, 'why')).out).toContain(SAID);
    const r = await both(p);
    expect(ran(r)).toEqual([]);
    expect(said(r)).toEqual([SAID]);
    const out = r.out.split('\n');
    expect(out.indexOf(SAID)).toBeGreaterThan(
      out.findIndex((l) => l.includes('Tests ')),
    );
    expect(said(await both(p))).toEqual([]);
    expect((await cli(p.dir, 'why')).out).not.toContain(SAID);
  });

  it('is not said for a change a test executes', async () => {
    const p = project(files());
    await both(p);
    edit(p.dir, 'lib.ts', 'return 1;', 'return 1 + 0;');
    expect(
      (await cli(p.dir, 'why')).out.filter((l) => l.startsWith('you')),
    ).toEqual([]);
    const r = await both(p);
    expect(ran(r)).toEqual(['a one']);
    expect(said(r)).toEqual([]);
  });

  it('is not said for the config file, which every record depends on, nor for a unit that is gone', async () => {
    const p = project(files());
    await both(p);
    edit(p.dir, 'vitest.config.mjs', 'maxWorkers: 2', 'maxWorkers: 1');
    const r = await both(p);
    expect(ran(r)).toEqual(['a one', 'a two']);
    expect(lines(r, 'you')).toEqual([]);
    edit(p.dir, 'lib.ts', 'export function unused() { return 9; }\n', '');
    expect(lines(await both(p), 'you')).toEqual([]);
  });

  it('is said for a file above the folder vitest runs in', async () => {
    const all = files();
    const p = project(
      {
        'lib.ts': all['lib.ts']!,
        'app/a.spec.ts': all['a.spec.ts']!.replace("'./lib'", "'../lib'"),
      },
      '',
      'app',
    );
    expect(said(await both(p))).toEqual([]);
    edit(p.dir, 'lib.ts', 'return 9;', 'return 10;');
    const r = await both(p);
    expect(ran(r)).toEqual([]);
    expect(said(r)).toEqual([
      'you changed `../lib.ts#unused`; no test executes it',
    ]);
  });
});

describe('before and after', { timeout: 120_000 }, () => {
  const SETTINGS = [
    LOG,
    'export default {',
    "  before: { check: () => { log('step check'); if (process.env['FAIL_CHECK']) throw new Error('check broke'); } },",
    "  after: { pack: async () => { log('step pack'); if (process.env['FAIL_PACK']) throw new Error('pack broke'); }, build: { run: () => log('step build'), always: true } },",
    '};',
    '',
  ].join('\n');
  const files = (): Files => ({
    'alibi.config.ts': SETTINGS,
    'lib.ts':
      'export function one() { return 1; }\nexport function spare() { return 2; }\n',
    'a.spec.ts': `${LOG}import { expect, it } from 'vitest';\nimport { one } from './lib';\nlog('load a');\nit('a one', () => { log('ran a one'); expect(one()).toBe(1); });\n`,
  });
  const steps = (o: Out) => o.log.filter((l) => l.startsWith('step '));
  const said = (o: Out) => lines(o, 'alibi: ');

  it('run before the tests and after them; skipped while nothing structural changed; `always` never skipped', async () => {
    const p = project(files());
    const first = await both(p);
    expect(first.log).toEqual([
      'step check',
      'load a',
      'ran a one',
      'step pack',
      'step build',
    ]);
    expect(said(first)).toEqual([
      'alibi: before "check" ran',
      'alibi: after "pack" ran',
      'alibi: after "build" ran',
    ]);
    // The config imports the plugin's source by path: the tree takes in the files it imports after one run.
    await both(p);
    const second = await both(p);
    expect(steps(second)).toEqual(['step build']);
    expect(said(second)).toEqual([
      'alibi: before "check" skipped: nothing structural changed since it last passed',
      'alibi: after "pack" skipped: nothing structural changed since it last passed',
      'alibi: after "build" ran',
    ]);
    edit(p.dir, 'lib.ts', 'return 2;', 'return 3;');
    expect(steps(await both(p))).toEqual([
      'step check',
      'step pack',
      'step build',
    ]);
    expect(steps(await both(p))).toEqual(['step build']);
  });

  it('run again after their own text in the settings file is edited, and only then', async () => {
    const own = files();
    const p = project(
      {
        'pnpm-workspace.yaml': "packages: ['pkg']\n",
        'alibi.config.ts': own['alibi.config.ts']!,
        'pkg/package.json': '{ "type": "module" }\n',
        'pkg/lib.ts': own['lib.ts']!,
        'pkg/a.spec.ts': own['a.spec.ts']!,
      },
      '',
      'pkg',
    );
    await both(p);
    expect(steps(await both(p))).toEqual(['step build']);
    edit(p.dir, 'alibi.config.ts', "log('step check');", "log('step check');;");
    expect(steps(await both(p))).toEqual([
      'step check',
      'step pack',
      'step build',
    ]);
    expect(steps(await both(p))).toEqual(['step build']);
  });

  it('a before that throws fails the run before any test; an after runs after a failing run, and one that throws fails the run', async () => {
    const p = project(files());
    const broke = await run(p, { env: { FAIL_CHECK: '1' } });
    expect(broke.log).toEqual(['step check']);
    expect(broke.code).toBe(1);
    expect(broke.error).toBe(
      'alibi: before "check" failed, so the run fails: check broke | Error: check broke',
    );
    edit(p.dir, 'a.spec.ts', 'toBe(1)', 'toBe(2)');
    const failing = await both(p);
    expect(failing.code).toBe(1);
    expect(failing.log).toEqual([
      'step check',
      'load a',
      'ran a one',
      'load a',
      'ran a one',
      'step pack',
      'step build',
    ]);
    edit(p.dir, 'a.spec.ts', 'toBe(2)', 'toBe(1)');
    const after = await run(p, { env: { FAIL_PACK: '1' } });
    expect(after.log).toEqual([
      'step check',
      'load a',
      'ran a one',
      'step pack',
    ]);
    expect(after.tests).toEqual({ 'a.spec.ts > a one': 'passed' });
    expect(`${after.error ?? ''}${after.out}`).toContain(
      'alibi: after "pack" failed, so the run fails: pack broke',
    );
    expect(after.code).toBe(1);
  });

  it('may import a module while they run', async () => {
    const p = project({
      ...files(),
      'alibi.config.ts': [
        LOG,
        'export default {',
        "  before: { host: async () => { const os = await import('node:os'); log(`step host ${typeof os.hostname}`); } },",
        "  after: { arch: async () => { const os = await import('node:os'); log(`step arch ${typeof os.arch}`); } },",
        '};',
        '',
      ].join('\n'),
    });
    const tool = await run(p);
    expect(tool.error).toBeUndefined();
    expect(steps(tool)).toEqual(['step host function', 'step arch function']);
    const plain = await run(p, { plain: true });
    expect([tool.code, tool.tests]).toEqual([plain.code, plain.tests]);
  });

  it('can import no more once the run has ended: the settings file runs until the instance closes', async () => {
    const KEY = '__alibiAfterRun';
    const g = globalThis as Record<string, unknown>;
    onTestFinished(() => {
      delete g[KEY];
    });
    const p = project({
      ...files(),
      'alibi.config.ts': [
        LOG,
        'export default {',
        `  before: { keep: () => { (globalThis as Record<string, unknown>)['${KEY}'] = async () => (await import('node:os')).platform(); log('step keep'); } },`,
        '};',
        '',
      ].join('\n'),
    });
    const r = await run(p);
    expect(r.error).toBeUndefined();
    expect(steps(r)).toEqual(['step keep']);
    const later = g[KEY] as () => Promise<string>;
    expect(typeof later).toBe('function');
    await expect(later()).rejects.toThrow('Vite module runner has been closed');
  });
});

describe('testOutput', { timeout: 120_000 }, () => {
  const files = (on: boolean): Files => ({
    ...(on
      ? { 'alibi.config.ts': 'export default { testOutput: true };\n' }
      : {}),
    'lib.ts':
      'export function one() { return 1; }\nexport function two() { return 2; }\n',
    'a.spec.ts': `${LOG}import { expect, it } from 'vitest';\nimport { one } from './lib';\nit('a prints', () => { log('ran a prints'); console.log('printed a'); expect(one()).toBe(1); });\nit('a quiet', () => { log('ran a quiet'); });\nit('a both', () => { log('ran a both'); console.log('out a'); console.error('err a'); });\n`,
    'b.spec.ts': `${LOG}import { expect, it } from 'vitest';\nimport { two } from './lib';\nit('b two', () => { log('ran b two'); expect(two()).toBe(2); });\nit('b prints', async () => { log('ran b prints'); console.log('printed b'); await new Promise((r) => setTimeout(r, 5)); console.log('later b'); });\n`,
  });

  /** The default reporter's console blocks, each with its header and text, sorted. */
  const blocks = (o: Out) =>
    [...o.out.matchAll(/^(stdout|stderr) \| ([^\n]*)\n([\s\S]*?)\n\n/gm)]
      .map((m) => `${m[1]} | ${m[2]}\n${m[3]}`)
      .sort();

  it('off: what a cached test printed is not replayed, for a file kept out of the run and for a test replayed in the worker', async () => {
    const p = project(files(false));
    const first = await run(p);
    expect(blocks(first)).toHaveLength(5);
    edit(p.dir, 'lib.ts', 'return 2;', 'return 1 + 1;');
    const r = await run(p);
    expect(ran(r)).toEqual(['b two']);
    expect(blocks(r)).toEqual([]);
    expect(r.tests).toEqual({
      'a.spec.ts > a both': 'passed',
      'a.spec.ts > a prints': 'passed',
      'a.spec.ts > a quiet': 'passed',
      'b.spec.ts > b prints': 'passed',
      'b.spec.ts > b two': 'passed',
    });
  });

  it('on: replayed as the run that made the store printed it, in the default and junit reporters', async () => {
    const p = project(files(true));
    const first = await both(p);
    expect(blocks(first)).toHaveLength(5);
    const dropped = await both(p);
    expect(ran(dropped)).toEqual([]);
    expect(blocks(dropped)).toEqual(blocks(first));
    expect(dropped.tests).toEqual(first.tests);
    edit(p.dir, 'lib.ts', 'return 2;', 'return 1 + 1;');
    const part = await both(p);
    expect(ran(part)).toEqual(['b two']);
    expect(blocks(part)).toEqual(blocks(first));
    expect(part.tests).toEqual(first.tests);
    expect(blocks(await both(p))).toEqual(blocks(first));
  });

  it('turned on where the environment key does not see it: a file whose entry holds no output runs once, and alibi why says so', async () => {
    const p = project(
      files(false),
      '',
      '',
      "{ testOutput: process.env['ALIBI_OUT'] === '1' }",
    );
    const on = { env: { ALIBI_OUT: '1' } };
    await run(p);
    expect(ran(await run(p))).toEqual([]);
    process.env['ALIBI_OUT'] = '1';
    const said = await cli(p.dir, 'why').finally(
      () => delete process.env['ALIBI_OUT'],
    );
    const whole = (f: string) => [
      `${f}: every test runs`,
      '  its record holds no console output, and testOutput is on',
    ];
    expect(said.out).toEqual([...whole('a.spec.ts'), ...whole('b.spec.ts')]);
    const first = await run(p, on);
    expect(ran(first)).toHaveLength(5);
    expect(blocks(first)).toHaveLength(5);
    const again = await run(p, on);
    expect(ran(again)).toEqual([]);
    expect(blocks(again)).toEqual(blocks(first));
    const off = await run(p);
    expect(ran(off)).toEqual([]);
    expect(blocks(off)).toEqual([]);
    edit(p.dir, 'lib.ts', 'return 2;', 'return 1 + 1;');
    const part = await run(p);
    expect(ran(part)).toEqual(['b two']);
    expect(blocks(part)).toEqual([]);
  });
});
