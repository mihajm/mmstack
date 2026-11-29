import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import {
  MODULES,
  PLUGIN,
  SCRATCH,
  copyPackage,
  differ,
  edit,
  go,
  sha,
  view,
  workspace,
  type Go,
  type Out,
} from './packages.support';
import { Store, storeDir } from './store';

const LOG = join(SCRATCH, 'key.results.txt');
const note = (line: string) => appendFileSync(LOG, `${line}\n`);

const keyOf = (dir: string) => new Store(storeDir(dir)).envs('')?.current;

const partsDiffer = (
  a: { parts: readonly (readonly [string, string])[] } | undefined,
  b: { parts: readonly (readonly [string, string])[] } | undefined,
) => {
  const m = new Map((a?.parts ?? []).map(([n, h]) => [n, h]));
  const out: string[] = [];
  for (const [n, h] of b?.parts ?? []) {
    if (m.get(n) !== h) out.push(n);
    m.delete(n);
  }
  return [...out, ...[...m.keys()].map((n) => `${n} (gone)`)];
};

const CONFIG = `import { alibi } from ${JSON.stringify(PLUGIN)};
import { base } from './conf.mjs';
export default {
  plugins: process.env.ALIBI_OFF ? [] : [alibi()],
  test: {
    include: ['**/*.spec.ts'],
    fsModuleCache: false,
    globalSetup: ['./gs.ts'],
    forceRerunTriggers: ['**/package.json/**', '**/{vitest,vite}.config.*/**', '**/trigger.txt'],
    env: { LOADS: process.env.S4_LOADS ?? '', BASE: String(base) },
  },
};
`;

const LOGLINE =
  "import { appendFileSync } from 'node:fs';\nconst log = (s: string) => { if (process.env['LOADS']) appendFileSync(process.env['LOADS'], `${s}\\n`); };";

const spec = (n: string, body: string, head = '') =>
  `${LOGLINE}\n${head}\nimport { expect, it } from 'vitest';\nlog('load ${n}');\n${body}\n`;

/** A small workspace: three spec files, a config file that imports a file, a global setup with its closure, tsconfigs, a package. */
function small(): string {
  return workspace(
    'key',
    {
      'vitest.config.mjs': CONFIG,
      'conf.mjs': 'export const base = 1;\n',
      'gs.ts':
        "import { g } from './gk';\nexport default ({ provide }: { provide: (k: string, v: number) => void }) => { provide('g', g); };\n",
      'gk.ts': 'export const g = 1;\n',
      'tsconfig.json':
        '{ "extends": "./configs/base.json", "compilerOptions": { "strict": true } }\n',
      'configs/base.json': '{ "compilerOptions": { "target": "es2022" } }\n',
      'other/tsconfig.lib.json': '{ "compilerOptions": {} }\n',
      'nested/package.json': '{ "name": "nested", "private": true }\n',
      'trigger.txt': 'one',
      '.env': 'VITE_X=a\n',
      'node_modules/hand/package.json':
        '{ "name": "hand", "version": "1.0.0", "type": "module", "main": "index.js" }\n',
      'node_modules/hand/index.js': 'export const h = 1;\n',
      'lib.ts': 'export const one = () => 1;\n',
      'a.spec.ts': spec(
        'a',
        "it('a1', () => { expect(one()).toBe(1); });\nit('a2', () => { expect(2).toBe(2); });",
        "import { one } from './lib';",
      ),
      'b.spec.ts': spec(
        'b',
        "it('b1', () => { expect(h).toBe(1); });",
        "import { h } from 'hand';",
      ),
      'c.spec.ts': spec('c', "it('c1', () => { expect(3).toBe(3); });"),
    },
    'proj',
  );
}

const SPECS = ['a.spec.ts', 'b.spec.ts', 'c.spec.ts'];

type Tally = { lines: string[]; findings: string[] };

async function pair(
  dir: string,
  o: Go,
): Promise<{ tool: Out; plain: Out; d: string[] }> {
  const tool = await go(dir, o);
  const plain = await go(dir, { ...o, plugin: false });
  return { tool, plain, d: differ(view(tool), view(plain)) };
}

/** One input changed alone: every spec file runs, the key moves, the next run loads none. */
async function input(
  t: Tally,
  dir: string,
  o: Go,
  specs: string[],
  name: string,
  apply: () => void,
  undo: () => void,
  changed: Go = o,
) {
  const before = keyOf(dir);
  apply();
  try {
    const r = await pair(dir, changed);
    const after = keyOf(dir);
    const still = await pair(dir, changed);
    const ok =
      JSON.stringify(r.tool.ran) === JSON.stringify(specs) &&
      before?.key !== after?.key &&
      still.tool.ran.length === 0 &&
      r.d.length === 0 &&
      still.d.length === 0;
    const line = `${name}: ran ${JSON.stringify(r.tool.ran)}, key ${before?.key === after?.key ? 'same' : `moved (${partsDiffer(before, after).join(', ')})`}, next run ran ${JSON.stringify(still.tool.ran)}${r.d.length || still.d.length ? `; differs from plain: ${[...r.d, ...still.d].join('; ')}` : ''}`;
    t.lines.push(line);
    if (!ok) t.findings.push(line);
  } finally {
    undo();
  }
  await go(dir, o);
  const back = await pair(dir, o);
  if (back.tool.ran.length !== 0 || back.d.length)
    t.findings.push(
      `${name}, put back: the second run ran ${JSON.stringify(back.tool.ran)}; ${back.d.join('; ')}`,
    );
}

/** Something not in the key: nothing runs, the report is a plain run's with the same flags, and the next plain-flag run loads none. */
async function outside(t: Tally, dir: string, o: Go, name: string, flag: Go) {
  const before = keyOf(dir);
  const r = await pair(dir, {
    ...o,
    ...flag,
    test: { ...o.test, ...flag.test },
  });
  const after = keyOf(dir);
  const next = await pair(dir, o);
  const ok =
    r.tool.ran.length === 0 &&
    r.d.length === 0 &&
    next.tool.ran.length === 0 &&
    next.d.length === 0 &&
    before?.key === after?.key;
  const line = `${name}: ran ${JSON.stringify(r.tool.ran)}, key ${before?.key === after?.key ? 'same' : `moved (${partsDiffer(before, after).join(', ')})`}, tests reported ${Object.keys(r.tool.tests).length} (plain ${Object.keys(r.plain.tests).length}); next run ran ${JSON.stringify(next.tool.ran)}${r.d.length || next.d.length ? `; differs from plain: ${[...r.d, ...next.d].join('; ')}` : ''}`;
  t.lines.push(line);
  if (!ok) t.findings.push(line);
}

const bin = join(MODULES, '.bin', 'vitest');

/** A run of the vitest command line in its own process, under a time limit; the spec files it loaded, the key, the exit code. */
function cli(dir: string, n: number) {
  const loads = join(
    SCRATCH,
    'reports',
    `${sha(dir).slice(0, 16)}.cli.loads.txt`,
  );
  writeFileSync(loads, '');
  const json = join(
    SCRATCH,
    'reports',
    `${sha(dir).slice(0, 16)}.cli${n}.json`,
  );
  const r = spawnSync(
    '/usr/bin/perl',
    [
      '-e',
      'alarm shift; exec @ARGV',
      '180',
      bin,
      'run',
      '--root',
      dir,
      '--config',
      join(dir, 'vitest.config.mjs'),
      '--reporter=json',
      `--outputFile=${json}`,
    ],
    {
      cwd: dir,
      env: { ...process.env, S4_LOADS: loads, ALIBI_OFF: '' },
      encoding: 'utf8',
    },
  );
  const loaded = readFileSync(loads, 'utf8')
    .split('\n')
    .filter((l) => l.startsWith('load '))
    .map((l) => l.slice(5))
    .sort();
  const report = existsSync(json)
    ? (JSON.parse(readFileSync(json, 'utf8')) as {
        numPassedTests: number;
        success: boolean;
      })
    : undefined;
  return {
    status: r.status,
    loaded,
    key: keyOf(dir)?.key,
    passed: report?.numPassedTests,
    out: `${r.stdout}${r.stderr}`.slice(-800),
  };
}

const LOCKS = [
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
];

describe('the key: what a record is valid for', () => {
  it(
    'a small project through the whole tool',
    { timeout: 1_200_000 },
    async () => {
      const dir = small();
      const ws = dirname(dir);
      const t: Tally = { lines: [], findings: [] };
      const o: Go = { config: 'vitest.config.mjs', env: { S4_LOADS: '' } };

      const procs = [cli(dir, 1), cli(dir, 2), cli(dir, 3)];
      t.lines.push(
        `three processes: ${JSON.stringify(procs.map((p) => ({ status: p.status, loaded: p.loaded, key: p.key?.slice(0, 12), passed: p.passed })))}`,
      );
      if (
        new Set(procs.map((p) => p.key)).size !== 1 ||
        procs[0]!.key === undefined ||
        procs[0]!.loaded.length !== 3 ||
        procs
          .slice(1)
          .some(
            (p) => p.loaded.length !== 0 || p.status !== 0 || p.passed !== 4,
          )
      )
        t.findings.push(`three processes: ${JSON.stringify(procs)}`);

      await go(dir, o);
      const base = await pair(dir, o);
      if (base.tool.ran.length || base.d.length)
        t.findings.push(
          `a second instance with nothing changed: ran ${JSON.stringify(base.tool.ran)}; ${base.d.join('; ')}`,
        );

      const keep = (path: string) => {
        const p = join(dir, path);
        const had = existsSync(p) ? readFileSync(p) : undefined;
        return () =>
          had === undefined
            ? rmSync(p, { force: true })
            : writeFileSync(p, had);
      };
      const change = async (
        name: string,
        path: string,
        from: string,
        to: string,
      ) => {
        const back = keep(path);
        await input(
          t,
          dir,
          o,
          SPECS,
          name,
          () => edit(dir, path, from, to),
          back,
        );
      };

      await change(
        'the config file',
        'vitest.config.mjs',
        'fsModuleCache: false,',
        'fsModuleCache: false, testTimeout: 4999,',
      );
      await change('a file the config file imports', 'conf.mjs', '= 1', '= 2');
      await change(
        'the global setup file',
        'gs.ts',
        "provide('g', g)",
        "provide('g', g + 0)",
      );
      await change('a file the global setup imports', 'gk.ts', '= 1', '= 2');
      await change(
        'the tsconfig of the project',
        'tsconfig.json',
        '"strict": true',
        '"strict": false',
      );
      await change(
        'a tsconfig it extends by another name',
        'configs/base.json',
        'es2022',
        'es2023',
      );
      await change(
        'an unrelated tsconfig in the workspace',
        'other/tsconfig.lib.json',
        '{}',
        '{ "strict": true }',
      );
      await change(
        'a package.json in the workspace',
        'nested/package.json',
        '"private": true',
        '"private": false',
      );
      await change(
        'a file of a custom forceRerunTriggers',
        'trigger.txt',
        'one',
        'two',
      );
      await change('.env with a prefixed value', '.env', '=a', '=b');
      for (const lock of LOCKS) {
        const p = join(ws, lock);
        const had = existsSync(p) ? readFileSync(p) : undefined;
        await input(
          t,
          dir,
          o,
          SPECS,
          `the lockfile ${lock}`,
          () => writeFileSync(p, `${had ?? ''}# changed\n`),
          () =>
            had === undefined
              ? rmSync(p, { force: true })
              : writeFileSync(p, had),
        );
      }
      const cfg = (name: string, test: Go['test'], vite?: Go['vite']) =>
        input(
          t,
          dir,
          o,
          SPECS,
          name,
          () => undefined,
          () => undefined,
          {
            ...o,
            test: { ...o.test, ...test },
            ...(vite ? { vite } : {}),
          },
        );
      await cfg('a config field (testTimeout)', { testTimeout: 4321 });
      await cfg('an env value of the config', {
        env: { LOADS: '', BASE: '1', MORE: 'x' },
      });
      await cfg('the pool', { pool: 'threads' });
      await cfg('define', {}, { define: { __ALIBI_DEFINE__: '1' } });
      const shuffled: Go = {
        ...o,
        test: { ...o.test, sequence: { shuffle: true, seed: 7 } },
      };
      await go(dir, shuffled);
      await input(
        t,
        dir,
        shuffled,
        SPECS,
        'the seed alone, with shuffle on',
        () => undefined,
        () => undefined,
        {
          ...o,
          test: { ...o.test, sequence: { shuffle: true, seed: 8 } },
        },
      );
      await go(dir, o);

      await outside(t, dir, o, '-t', { cli: { testNamePattern: 'a1' } });
      await outside(t, dir, o, 'a file filter', { filters: ['a.spec'] });
      await outside(t, dir, o, 'another maxWorkers', {
        test: { maxWorkers: 1 },
      });
      await outside(t, dir, o, 'fileParallelism off', {
        test: { fileParallelism: false },
      });
      await outside(t, dir, o, '--bail', { cli: { bail: 1 } });
      await outside(t, dir, o, '--shard 1/2', { cli: { shard: '1/2' } });
      await outside(t, dir, o, '--shard 2/2', { cli: { shard: '2/2' } });
      await outside(t, dir, o, 'the seed with shuffle off', {
        test: { sequence: { seed: 12345 } },
      });
      await outside(t, dir, o, 'a reporter', {
        reporters: ['default', 'junit'],
      });

      const pkg = join(dir, 'node_modules/hand/index.js');
      writeFileSync(pkg, 'export const h = 2;\n');
      try {
        const r = await pair(dir, o);
        t.lines.push(
          `OUTSIDE THE CLAIM a file under node_modules edited, no version or lockfile change: tool ran ${JSON.stringify(r.tool.ran)}; tool vs plain: ${r.d.length ? r.d.join('; ') : 'equal'}`,
        );
      } finally {
        writeFileSync(pkg, 'export const h = 1;\n');
      }
      await go(dir, o);

      let coverage: string;
      try {
        const r = await go(dir, {
          ...o,
          test: { coverage: { enabled: true } },
        });
        coverage = `ran ${JSON.stringify(r.ran)}, exit ${String(r.code)}, alibi said ${JSON.stringify(r.out.split('\n').filter((l) => /alibi/.test(l)))}, out ${JSON.stringify(r.out.slice(0, 400))}`;
      } catch (e) {
        coverage = `threw ${String(e).slice(0, 400)}`;
      }
      t.lines.push(`coverage.enabled: ${coverage}`);

      for (const l of t.lines) note(`small: ${l}`);
      for (const f of t.findings) note(`small: MISMATCH ${f}`);
      expect(t.findings).toEqual([]);
    },
  );

  it(
    'a copy of packages/mesh/protocol through the whole tool',
    { timeout: 1_200_000 },
    async () => {
      const name = 'packages/mesh/protocol';
      const dir = copyPackage(name, 'kpkg');
      const ws = dir.slice(0, dir.length - name.length - 1);
      const t: Tally = { lines: [], findings: [] };
      const o: Go = {
        test: {
          globals: true,
          environment: 'node',
          include: ['src/**/*.spec.ts'],
        },
      };
      const keys: (string | undefined)[] = [];
      const runs: string[][] = [];
      for (let i = 0; i < 3; i++) {
        const r = await go(dir, o);
        keys.push(r.tree?.p.env);
        runs.push(r.ran);
      }
      const specs = runs[0]!;
      t.lines.push(
        `three instances: keys ${keys.map((k) => k?.slice(0, 12)).join(' ')}; ran ${runs.map((r) => r.length).join(' ')}`,
      );
      if (
        new Set(keys).size !== 1 ||
        runs[1]!.length ||
        runs[2]!.length ||
        specs.length === 0
      )
        t.findings.push(`three instances: ${JSON.stringify({ keys, runs })}`);
      const change = (
        label: string,
        path: string,
        from: string,
        to: string,
      ) => {
        const p = join(ws, path);
        const had = readFileSync(p);
        return input(
          t,
          dir,
          o,
          specs,
          label,
          () => edit(ws, path, from, to),
          () => writeFileSync(p, had),
        );
      };
      await change(
        'the root tsconfig.base.json',
        'tsconfig.base.json',
        '"es2025"',
        '"es2024"',
      );
      await change(
        'the package tsconfig.spec.json',
        `${name}/tsconfig.spec.json`,
        '"outDir"',
        '"declarationDir": "x", "outDir"',
      );
      await change(
        'a field of the package package.json that decides what loads',
        `${name}/package.json`,
        '"name"',
        '"imports": { "#x": "./x.js" }, "name"',
      );
      await change(
        'the lockfile',
        'pnpm-lock.yaml',
        "lockfileVersion: '9.0'",
        "lockfileVersion: '9.0'\n# changed",
      );
      await input(
        t,
        dir,
        o,
        specs,
        'a config field (testTimeout)',
        () => undefined,
        () => undefined,
        {
          ...o,
          test: { ...o.test, testTimeout: 4321 },
        },
      );
      await go(dir, o);
      await outside(t, dir, o, '-t', { cli: { testNamePattern: 'relay' } });
      await outside(t, dir, o, 'a file filter', { filters: ['relay'] });
      await outside(t, dir, o, 'another maxWorkers', {
        test: { maxWorkers: 1 },
      });
      await outside(t, dir, o, '--shard 1/3', { cli: { shard: '1/3' } });
      await outside(t, dir, o, 'the seed with shuffle off', {
        test: { sequence: { seed: 99 } },
      });
      await outside(t, dir, o, 'a reporter', { reporters: ['default'] });
      for (const l of t.lines) note(`mesh: ${l}`);
      for (const f of t.findings) note(`mesh: MISMATCH ${f}`);
      expect(t.findings).toEqual([]);
    },
  );
});
