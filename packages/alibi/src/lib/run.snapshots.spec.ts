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
import { stripVTControlCharacters } from 'node:util';
import { describe, expect, it } from 'vitest';
import { createVitest } from 'vitest/node';
import type { JsonTestResults, Vitest } from 'vitest/node';
import { alibi } from './plugin';
import { Session, WORDS } from './run';

const MODULES = resolve(import.meta.dirname, '../../../../node_modules');

type Files = Record<string, string>;

function project(files: Files): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-snap-')));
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
  view: {
    code: number | string | undefined;
    snapshot: unknown;
    said: string[];
    tests: Record<string, string>;
  };
  ran: string[];
  vitest: Vitest;
};

let runs = 0;

async function go(
  dir: string,
  o: { plugin?: boolean; env?: Record<string, string>; update?: boolean } = {},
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
  const loads = `${dir}.loads.txt`;
  writeFileSync(loads, '');
  const exitCode = process.exitCode;
  process.exitCode = undefined;
  const env = { ...o.env, LOADS: loads };
  for (const [k, v] of Object.entries(env)) process.env[k] = v;
  const v = await createVitest(
    {
      root: dir,
      config: false,
      watch: false,
      reporters: ['default', 'json'],
      outputFile: { json },
      ...(o.update === true ? { update: true } : {}),
    },
    {
      plugins: o.plugin === false ? [] : [alibi()],
      cacheDir: join(dir, `.vite${n}`),
      logLevel: 'silent',
      test: { include: ['**/*.spec.ts'], fsModuleCache: false, maxWorkers: 2 },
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
    for (const k of Object.keys(env)) delete process.env[k];
  }
  const report = JSON.parse(readFileSync(json, 'utf8')) as JsonTestResults;
  const tests: Record<string, string> = {};
  for (const f of report.testResults)
    for (const a of f.assertionResults)
      tests[`${f.name.slice(dir.length + 1)} > ${a.fullName}`] =
        `${a.status} ${(a.failureMessages ?? []).map((m) => m.split('\n')[0]).join(' | ')}`;
  const said = out
    .split('\n')
    .map((l) => stripVTControlCharacters(l).trimEnd())
    .filter((l) => /^\s*(Snapshots|Tests|Test Files)\b/.test(l));
  return {
    code,
    out,
    view: { code, snapshot: report.snapshot, said, tests },
    ran: readFileSync(loads, 'utf8')
      .split('\n')
      .filter((l) => l.startsWith('ran '))
      .sort(),
    vitest: v,
  };
}

/** A run with the tool and a plain run: the json `snapshot` block, the "Snapshots" line, the tests, the exit code. */
async function both(dir: string, env?: Record<string, string>) {
  const tool = await go(dir, { env });
  const plain = await go(dir, { env, plugin: false });
  expect(tool.view, tool.out).toEqual(plain.view);
  return tool;
}

const HEAD = [
  "import { appendFileSync } from 'node:fs';",
  "import { expect, it } from 'vitest';",
  "const log = (s: string) => appendFileSync(process.env['LOADS']!, `${s}\\n`);",
].join('\n');

const S = [
  HEAD,
  "import { helper, one } from './lib';",
  'helper();',
  "it('s1', () => { log('ran s1'); expect({ a: one() }).toMatchSnapshot(); });",
  "it('s2', () => { log('ran s2'); expect('x').toMatchSnapshot(); expect('y').toMatchSnapshot(); });",
  "it('i1', () => { log('ran i1'); expect(5).toMatchInlineSnapshot(`5`); });",
  "it('plain', () => { log('ran plain'); expect(1).toBe(1); });",
  '',
].join('\n');

const O = [
  HEAD,
  "it('o1', () => { log('ran o1'); expect(1).toMatchSnapshot(); });",
  "it('o2', () => { log('ran o2'); expect(2).toMatchSnapshot(); });",
  '',
].join('\n');

const LIB =
  "export function one() { return 1; }\nexport function extra() { return 2; }\nexport function helper() { if (process.env['ALIBI_K_GROW']) extra(); }\n";

/** Two spec files with snapshots, written by a first run and recorded by a second. */
async function recorded() {
  const dir = project({ 'lib.ts': LIB, 's.spec.ts': S, 'o.spec.ts': O });
  await go(dir);
  await go(dir);
  return dir;
}

describe(
  "vitest's snapshot summary reads as a plain run's",
  { timeout: 120_000 },
  () => {
    it('nothing changed: every file reported from the store counts what its tests matched', async () => {
      const dir = await recorded();
      const tool = await both(dir);
      expect(tool.ran).toEqual([]);
      expect(tool.view.snapshot).toMatchObject({ matched: 6, total: 6 });
    });

    it('one of two snapshot tests of a file edited: the replayed one counts as matched', async () => {
      const dir = await recorded();
      edit(dir, 's.spec.ts', "expect('y')", "expect('y' + '')");
      const tool = await both(dir);
      expect(tool.ran).toEqual(['ran s2']);
      expect((await both(dir)).ran).toEqual([]);
    });

    it("a snapshot file edited by hand: the test runs and fails as plain, and the counts are a plain run's", async () => {
      const dir = await recorded();
      const snap = join(dir, '__snapshots__/s.spec.ts.snap');
      writeFileSync(
        snap,
        readFileSync(snap, 'utf8').replace('"a": 1', '"a": 2'),
      );
      const tool = await both(dir);
      expect(tool.view.tests['s.spec.ts > s1']).toContain('failed');
      expect(tool.view.said).toContain('  Snapshots  1 failed');
    });

    it('an obsolete snapshot: said as plain says it, also when the file is reported from the store', async () => {
      const dir = await recorded();
      edit(
        dir,
        'o.spec.ts',
        "it('o2', () => { log('ran o2'); expect(2).toMatchSnapshot(); });\n",
        '',
      );
      const tool = await both(dir);
      expect(tool.view.said).toContain('  Snapshots  1 obsolete');
      const next = await both(dir);
      expect(next.ran).toEqual([]);
      expect(next.view.said).toContain('  Snapshots  1 obsolete');
    });

    it('a file that ran in part replaced by its full run: the full run counts', async () => {
      const dir = await recorded();
      edit(dir, 'lib.ts', 'return 1;', 'return 1 + 0;');
      const tool = await both(dir, { ALIBI_K_GROW: '1' });
      expect(Session.of(tool.vitest).replaced.map((r) => r.guard)).toEqual([
        'grew',
      ]);
      expect(tool.view.snapshot).toMatchObject({ matched: 6, total: 6 });
    });

    it('-u: the tool steps aside, and the run is a plain one', async () => {
      const dir = await recorded();
      writeFileSync(
        join(dir, '__snapshots__/s.spec.ts.snap'),
        readFileSync(join(dir, '__snapshots__/s.spec.ts.snap'), 'utf8').replace(
          '"a": 1',
          '"a": 2',
        ),
      );
      const tool = await go(dir, { update: true });
      expect(tool.out).toContain(WORDS.update);
      expect(tool.ran).toHaveLength(6);
      expect(tool.view.snapshot).toMatchObject({ updated: 1, filesUpdated: 1 });
    });
  },
);
