import { spawn } from 'node:child_process';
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
import { createVitest } from 'vitest/node';
import { storeDir } from './store';
import { main, type Io } from './why';

const MODULES = resolve(import.meta.dirname, '../../../../node_modules');
const PLUGIN = resolve(import.meta.dirname, 'plugin.ts');

type Files = Record<string, string>;

/** A project in a fresh folder with a real `node_modules` of links and a config file that uses the tool. */
function project(files: Files): { dir: string; log: string } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-cli-')));
  mkdirSync(join(dir, 'node_modules'));
  for (const name of readdirSync(MODULES))
    if (!name.startsWith('.') || name === '.bin' || name === '.pnpm')
      symlinkSync(join(MODULES, name), join(dir, 'node_modules', name));
  const log = `${dir}.log`;
  writeFileSync(log, '');
  const all: Files = {
    'package.json': '{ "type": "module" }\n',
    'vitest.config.mjs': `import { alibi } from ${JSON.stringify(PLUGIN)};\nexport default { plugins: [alibi()], test: { include: ['**/*.spec.ts'], fsModuleCache: false, maxWorkers: 2 } };\n`,
    ...files,
  };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text.replaceAll('<LOG>', log));
  }
  return { dir, log };
}

const edit = (dir: string, path: string, from: string, to: string) => {
  const text = readFileSync(join(dir, path), 'utf8');
  if (!text.includes(from)) throw new Error(`${path} holds no ${from}`);
  writeFileSync(join(dir, path), text.replace(from, to));
};

const LOG = `import { appendFileSync } from 'node:fs';\nconst log = (s: string) => appendFileSync('<LOG>', \`\${s}\\n\`);\n`;

const LIB = [
  'export function one() { return 1; }',
  'export function two() { return 2; }',
  '',
].join('\n');

const A = `${LOG}import { expect, it } from 'vitest';\nimport { one, two } from './lib';\nlog('load a');\nit('a one', () => { log('ran a one'); expect(one()).toBe(1); });\nit('a two', () => { log('ran a two'); expect(two()).toBe(2); });\nit('a both', () => { log('ran a both'); expect(one() + two()).toBe(3); });\n`;

const B = `${LOG}import { expect, it } from 'vitest';\nimport { two } from './lib';\nlog('load b');\nit('b two', () => { log('ran b two'); expect(two()).toBe(2); });\n`;

/** A run of the project's own config with the plain reporter: its output. */
async function run(dir: string): Promise<string> {
  let out = '';
  const sink = new Writable({
    write(chunk, _e, done) {
      out += String(chunk);
      done();
    },
  });
  const code = process.exitCode;
  const v = await createVitest(
    'test',
    { root: dir, watch: false, run: true, reporters: ['default'] },
    { logLevel: 'silent' },
    { stdout: sink, stderr: sink },
  );
  try {
    await v.start();
  } finally {
    await v.close();
    process.exitCode = code;
  }
  return out;
}

/** The command in process: its exit code and the lines it printed. */
async function cli(dir: string, ...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = { out: (l) => void out.push(l), err: (l) => void err.push(l) };
  const code = await main(argv, dir, io);
  return { code, out, err };
}

/** Every file of the store and its bytes. */
function stored(dir: string): Files {
  const out: Files = {};
  const walk = (at: string) => {
    if (!existsSync(at)) return;
    for (const d of readdirSync(at, { withFileTypes: true }))
      if (d.isDirectory()) walk(join(at, d.name));
      else out[join(at, d.name)] = readFileSync(join(at, d.name), 'utf8');
  };
  walk(storeDir(dir));
  return out;
}

/** `why` in process, which must neither load a spec file nor touch the store. */
async function why(dir: string, log: string, ...files: string[]) {
  const before = stored(dir);
  const logged = readFileSync(log, 'utf8');
  const got = await cli(dir, 'why', ...files);
  expect(readFileSync(log, 'utf8')).toBe(logged);
  expect(stored(dir)).toEqual(before);
  return got;
}

describe('the alibi command', { timeout: 120_000 }, () => {
  it('clear: says there is no store, empties one there is, then says there is none', async () => {
    const { dir } = project({ 'lib.ts': LIB, 'a.spec.ts': A });
    const store = storeDir(dir);
    expect(await cli(dir, 'clear')).toEqual({
      code: 0,
      out: [`alibi: there is no store at ${store}`],
      err: [],
    });
    await run(dir);
    expect(readdirSync(join(store, 'records'))).toHaveLength(1);
    expect(await cli(dir, 'clear')).toEqual({
      code: 0,
      out: [`alibi: emptied the store at ${store}`],
      err: [],
    });
    expect(readdirSync(store)).toEqual([]);
    expect((await cli(dir, 'clear')).out).toEqual([
      `alibi: there is no store at ${store}`,
    ]);
  });

  it('no command, or an unknown one, says how to call each command, doctor included, exit 1', async () => {
    const { dir } = project({});
    for (const argv of [['clean'], []])
      expect(await cli(dir, ...argv)).toEqual({
        code: 1,
        out: [],
        err: [
          'usage: alibi why [files...] | alibi doctor <spec file> [--seed <n>] | alibi clear',
        ],
      });
  });

  it('why, with nothing changed: every file reported from the store, counted', async () => {
    const { dir, log } = project({
      'lib.ts': LIB,
      'a.spec.ts': A,
      'b.spec.ts': B,
    });
    await run(dir);
    expect(await why(dir, log)).toEqual({
      code: 0,
      out: [
        'a.spec.ts: nothing to run, 3 cached',
        'b.spec.ts: nothing to run, 1 cached',
      ],
      err: [],
    });
  });

  it('why, after an edit of one function: the tests it reaches, each with its reason, in file order', async () => {
    const { dir, log } = project({
      'lib.ts': LIB,
      'a.spec.ts': A,
      'b.spec.ts': B,
    });
    await run(dir);
    edit(dir, 'lib.ts', 'return 1;', 'return 0 + 1;');
    expect(await why(dir, log)).toEqual({
      code: 0,
      out: [
        'a.spec.ts: 2 to run, 1 cached',
        '  "a one": changed: lib.ts#one',
        '  "a both": changed: lib.ts#one',
        'b.spec.ts: nothing to run, 1 cached',
      ],
      err: [],
    });
    expect((await why(dir, log, 'b.spec')).out).toEqual([
      'b.spec.ts: nothing to run, 1 cached',
    ]);
  });

  it('why, after an edit of the config file: every file runs, and the changed part is named', async () => {
    const { dir, log } = project({ 'lib.ts': LIB, 'b.spec.ts': B });
    await run(dir);
    edit(dir, 'vitest.config.mjs', 'maxWorkers: 2', 'maxWorkers: 1');
    const got = await why(dir, log);
    expect(got.code).toBe(0);
    expect(got.out).toEqual([
      'b.spec.ts: every test runs',
      '  the environment changed: the config file vitest.config.mjs, vitest.config.mjs, which the config imports, vitest.config.mjs',
    ]);
  });

  it('why, after an addon that gives edges changed its own files: the changed part is named in the addon words', async () => {
    const tool = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-cli-tool-')));
    writeFileSync(join(tool, 'beta.js'), 'export const reads = 1;\n');
    const said = "the beta addon's own files";
    const { dir, log } = project({
      'lib.ts': LIB,
      'b.spec.ts': B,
      'beta.mjs': `export const beta = { name: 'beta', tool: { dir: ${JSON.stringify(tool)}, entries: ['beta'] }, edges: { id: 'beta 1', names: () => undefined, file: (_r, _f, name) => ({ path: name, hash: 'absent', opaque: false }) }, part: (rest) => (rest === '' ? ${JSON.stringify(said)} : undefined) };\n`,
      'vitest.config.mjs': `import { alibi } from ${JSON.stringify(PLUGIN)};\nimport { beta } from './beta.mjs';\nexport default { plugins: [alibi({ addons: [beta] })], test: { include: ['**/*.spec.ts'], fsModuleCache: false, maxWorkers: 2 } };\n`,
    });
    await run(dir);
    writeFileSync(join(tool, 'beta.js'), 'export const reads = 2;\n');
    const got = await why(dir, log);
    expect(got.code).toBe(0);
    expect(got.out).toEqual([
      'b.spec.ts: every test runs',
      `  the environment changed: ${said}`,
    ]);
  });

  it('why, for a file that always runs: by its mark and by alwaysRun', async () => {
    const { dir, log } = project({
      'lib.ts': LIB,
      'a.spec.ts': `// alibi-always-run\n${A}`,
      'b.spec.ts': B,
      'alibi.config.ts': "export default { alwaysRun: ['b.spec.ts'] };\n",
    });
    await run(dir);
    expect((await why(dir, log)).out).toEqual([
      'a.spec.ts: every test runs',
      '  always runs (marked)',
      'b.spec.ts: every test runs',
      '  always runs (marked)',
    ]);
  });

  it('why, for a new spec file with no entry', async () => {
    const { dir, log } = project({ 'lib.ts': LIB, 'b.spec.ts': B });
    await run(dir);
    writeFileSync(
      join(dir, 'c.spec.ts'),
      B.replace("'b two'", "'c two'").replaceAll('<LOG>', log),
    );
    expect((await why(dir, log)).out).toEqual([
      'b.spec.ts: nothing to run, 1 cached',
      'c.spec.ts: every test runs',
      '  no record yet',
    ]);
  });

  it('why, with a settings file that has an error: exit 1 with the error', async () => {
    const { dir, log } = project({
      'lib.ts': LIB,
      'b.spec.ts': B,
      'alibi.config.ts': "export default { wholeFile: 'b.spec.ts' };\n",
    });
    const got = await why(dir, log);
    expect(got.code).toBe(1);
    expect(got.err.join('\n')).toContain(
      `alibi: the settings in ${join(dir, 'alibi.config.ts')} are not valid:\n  "wholeFile" must be a list of globs`,
    );
  });

  it('why, for tests whose last result cannot be reused: the reason its record holds, test by test', async () => {
    const FS =
      "import { existsSync, readFileSync, writeFileSync } from 'node:fs';\nimport { expect, it } from 'vitest';\n";
    const { dir, log } = project({
      'lib.ts': LIB,
      'f.spec.ts': `${FS}const at = '<LOG>.count';\nit('flips', () => {\n  const n = existsSync(at) ? Number(readFileSync(at, 'utf8')) : 0;\n  writeFileSync(at, String(n + 1));\n  expect(n).toBeGreaterThan(0);\n});\n`,
      't.spec.ts': `${FS}it('throws', () => {\n  throw new TypeError('no');\n});\n`,
      'w.spec.ts': `${FS}const at = new URL('./data.txt', import.meta.url);\nit('writes', () => {\n  writeFileSync(at, 'x');\n  expect(readFileSync(at, 'utf8')).toBe('x');\n});\n`,
      'i.spec.ts': `${FS}it('imports', async () => {\n  const name = ['./li', 'b'].join('');\n  expect((await import(name)).one()).toBe(1);\n});\n`,
    });
    await run(dir);
    expect((await why(dir, log)).out).toEqual([
      'f.spec.ts: 1 to run, 0 cached',
      '  "flips": last result cannot be reused: it is flaky (it gave another result on the same inputs)',
      'i.spec.ts: 1 to run, 0 cached',
      '  "imports": last result cannot be reused: it ran a dynamic import whose specifier alibi cannot name',
      't.spec.ts: 1 to run, 0 cached',
      '  "throws": last result cannot be reused: it threw (TypeError)',
      'w.spec.ts: 1 to run, 0 cached',
      '  "writes": last result cannot be reused: it read data.txt, which its own run wrote',
    ]);
  });

  it('why, for a failure with cacheFailures off', async () => {
    const { dir, log } = project({
      'lib.ts': LIB,
      'b.spec.ts': B.replace('toBe(2)', 'toBe(3)'),
      'alibi.config.ts': 'export default { cacheFailures: false };\n',
    });
    await run(dir);
    expect((await why(dir, log)).out).toEqual([
      'b.spec.ts: 1 to run, 0 cached',
      '  "b two": last result cannot be reused: it failed, and cacheFailures is off',
    ]);
  });

  const PLAIN_CONFIG =
    "export default { test: { include: ['**/*.spec.ts'], fsModuleCache: false, maxWorkers: 2 } };\n";

  it('why, for files no project of the vitest config runs: says so once per file as given, exit 1, with the plugin or without', async () => {
    const files = {
      'lib.ts': LIB,
      'b.spec.ts': B,
      'other/c.check.ts': B,
    };
    const asked = ['other/c.check.ts', 'missing.spec.ts'];
    const said = asked.map(
      (f) =>
        `alibi: no vitest config here runs ${f}. If a build tool runs its tests, add its addon to alibi.config.ts`,
    );
    const used = project(files);
    await run(used.dir);
    expect(await why(used.dir, used.log, ...asked)).toEqual({
      code: 1,
      out: [],
      err: said,
    });
    const bare = project({ ...files, 'vitest.config.mjs': PLAIN_CONFIG });
    expect(await why(bare.dir, bare.log, ...asked)).toEqual({
      code: 1,
      out: [],
      err: said,
    });
  });

  it('why, for files of which only some are run by a project: each file no project runs is named, the others are answered, exit 1', async () => {
    const files = {
      'lib.ts': LIB,
      'a.spec.ts': A,
      'b.spec.ts': B,
      'other/c.check.ts': B,
    };
    const asked = ['other/c.check.ts', 'b.spec.ts', 'missing.spec.ts'];
    const said = ['other/c.check.ts', 'missing.spec.ts'].map(
      (f) =>
        `alibi: no vitest config here runs ${f}. If a build tool runs its tests, add its addon to alibi.config.ts`,
    );
    const used = project(files);
    await run(used.dir);
    expect(await why(used.dir, used.log, ...asked)).toEqual({
      code: 1,
      out: ['b.spec.ts: nothing to run, 1 cached'],
      err: said,
    });
    const bare = project({ ...files, 'vitest.config.mjs': PLAIN_CONFIG });
    expect(await why(bare.dir, bare.log, ...asked)).toEqual({
      code: 1,
      out: [],
      err: [
        ...said,
        'alibi: no project of this vitest config uses the alibi plugin',
      ],
    });
  });

  it('why, for a file a project runs that uses the plugin: the answer for that file', async () => {
    const { dir, log } = project({ 'lib.ts': LIB, 'b.spec.ts': B });
    await run(dir);
    expect(await why(dir, log, 'b.spec.ts')).toEqual({
      code: 0,
      out: ['b.spec.ts: nothing to run, 1 cached'],
      err: [],
    });
  });

  it('why, for a file a project runs that does not use the plugin, or with no file and no plugin: no project uses the plugin, exit 1', async () => {
    const { dir, log } = project({
      'lib.ts': LIB,
      'b.spec.ts': B,
      'vitest.config.mjs': PLAIN_CONFIG,
    });
    for (const asked of [['b.spec.ts'], []])
      expect(await why(dir, log, ...asked)).toEqual({
        code: 1,
        out: [],
        err: ['alibi: no project of this vitest config uses the alibi plugin'],
      });
  });

  const ANSWERS =
    "export default { addons: [{ name: 'answers', platform: { claims: () => false, cli: (command, _files, cwd, io) => { io.out(`answered ${command} in ${cwd}`); return Promise.resolve(0); } } }] };\n";

  const inLibrary = (marker: string) => {
    const { dir } = project({
      [marker]: marker.endsWith('.json') ? '{}\n' : 'packages: []\n',
      'alibi.config.mjs': ANSWERS,
      'projects/p/package.json': '{ "name": "p", "type": "module" }\n',
      'projects/p/lib.ts': LIB,
      'projects/p/b.spec.ts': B,
    });
    return dir;
  };

  const answered = async (at: string) => {
    for (const [command, ...rest] of [['why'], ['doctor', 'b.spec.ts']])
      expect(await cli(at, command!, ...rest)).toEqual({
        code: 0,
        out: [`answered ${command} in ${at}`],
        err: [],
      });
  };

  it('why and doctor, started at the workspace root or inside a library of a pnpm workspace: they read the settings file at the root', async () => {
    for (const marker of ['nx.json', 'angular.json'])
      await answered(inLibrary(marker));
    await answered(join(inLibrary('pnpm-workspace.yaml'), 'projects/p'));
  });

  it('why and doctor, started inside a library folder with its own package.json in a workspace of nx or of the Angular CLI: they read the settings file at the workspace root, as a run of the workspace does', async () => {
    for (const marker of ['nx.json', 'angular.json'])
      await answered(join(inLibrary(marker), 'projects/p'));
  });

  const READ_ME =
    "import { appendFileSync } from 'node:fs';\nappendFileSync('<LOG>', 'settings read\\n');\nexport default {};\n";

  const library = (marker: string) => {
    const { dir, log } = project({
      [marker]: marker.endsWith('.json') ? '{}\n' : 'packages: []\n',
      'alibi.config.mjs': READ_ME,
      'projects/p/package.json': '{ "name": "p", "type": "module" }\n',
      'projects/p/vitest.config.mjs': `import { alibi } from ${JSON.stringify(PLUGIN)};\nexport default { plugins: [alibi()], test: { include: ['**/*.spec.ts'], fsModuleCache: false, maxWorkers: 2 } };\n`,
      'projects/p/lib.ts': LIB,
      'projects/p/b.spec.ts': B,
    });
    return { log, lib: join(dir, 'projects/p') };
  };

  it.each(['nx.json', 'angular.json'])(
    'a plain vitest run started in a library folder of a workspace whose root holds %s: it reads the settings file at the root',
    async (marker) => {
      const { lib, log } = library(marker);
      await run(lib);
      expect(readFileSync(log, 'utf8').split('\n')).toEqual(
        expect.arrayContaining(['settings read', 'ran b two']),
      );
    },
  );

  it('a plain vitest run started in a library folder of a pnpm workspace: it reads the settings file at the root', async () => {
    const { lib, log } = library('pnpm-workspace.yaml');
    await run(lib);
    expect(readFileSync(log, 'utf8').split('\n')).toEqual(
      expect.arrayContaining(['settings read', 'ran b two']),
    );
  });

  it('clear, started in a library folder of a workspace of nx: it empties the store a run of that library wrote', async () => {
    const { lib } = library('nx.json');
    await run(lib);
    expect(Object.keys(stored(lib)).length).toBeGreaterThan(0);
    expect(await cli(lib, 'clear')).toEqual({
      code: 0,
      out: [`alibi: emptied the store at ${storeDir(lib)}`],
      err: [],
    });
    expect(Object.keys(stored(lib))).toEqual([]);
  });

  it('why, when vitest fails to start after the settings file loaded: the process exits, and the file can import no more', async () => {
    const KEY = '__alibiWhyRefused';
    const { dir } = project({
      'lib.ts': LIB,
      'a.spec.ts': A,
      'r.ts': 'export {};\n',
      'vitest.config.mjs': `import { alibi } from ${JSON.stringify(PLUGIN)};\nexport default { plugins: [alibi()], test: { include: ['**/*.spec.ts'], runner: './r.ts', fsModuleCache: false } };\n`,
      'alibi.config.ts': `(globalThis as Record<string, unknown>)['${KEY}'] = async () => (await import('node:os')).platform();\nexport default {};\n`,
    });
    const { dir: driver } = project({
      'vitest.config.mjs':
        "export default { test: { include: ['driver.spec.ts'] } };\n",
      'driver.spec.ts': [
        "import { writeFileSync } from 'node:fs';",
        "import { it } from 'vitest';",
        `import { main } from ${JSON.stringify(resolve(import.meta.dirname, 'why.ts'))};`,
        "it('drives', async () => {",
        '  const err: string[] = [];',
        `  const code = await main(['why'], ${JSON.stringify(dir)}, { out: () => {}, err: (l) => void err.push(l) });`,
        `  const later = (globalThis as Record<string, unknown>)['${KEY}'] as () => Promise<string>;`,
        '  let after: string;',
        '  try { after = `imports ${await later()}`; } catch (e) { after = (e as Error).message; }',
        `  writeFileSync(${JSON.stringify(join(dir, 'driven.json'))}, JSON.stringify({ code, err, after }));`,
        '});',
        '',
      ].join('\n'),
    });
    const child = await new Promise<{ code: number | null; out: string }>(
      (done) => {
        const c = spawn(
          '/usr/bin/perl',
          [
            '-e',
            'alarm shift; exec @ARGV',
            '90',
            join(driver, 'node_modules/.bin/vitest'),
            'run',
          ],
          { cwd: driver },
        );
        let out = '';
        c.stdout.on('data', (d) => (out += String(d)));
        c.stderr.on('data', (d) => (out += String(d)));
        c.on('close', (code) => done({ code, out }));
      },
    );
    expect(child.code, child.out).toBe(0);
    const driven = JSON.parse(
      readFileSync(join(dir, 'driven.json'), 'utf8'),
    ) as { code: number; err: string[]; after: string };
    expect(driven.code).toBe(1);
    expect(driven.err).toEqual([
      expect.stringContaining('it already sets a test runner'),
    ]);
    expect(driven.after).toContain('Vite module runner has been closed');
  });
});
