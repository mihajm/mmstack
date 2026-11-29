import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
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
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(HERE, '../../../..');
const SOURCE = process.env['ALIBI_K_SRC'] ?? HERE;
const CORE = resolve(HERE, '../../../alibi/src/lib');
const PACKAGE = resolve(HERE, '../..');
const ENTRY = "'@mmstack/alibi/addon'";
const CACHES = new Set(['.vite', '.vite-temp', '.vitest-cache', '.cache']);
const COLOR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');

export type Files = Record<string, string>;

export const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;

/** The step before the build, as the executor of a target in a workspace `base` made. */
export const STEP = './alibi-angular:unit-test';

export function write(dir: string, files: Files) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

/**
 * A folder in the OS temp folder with a real `node_modules` of links to this workspace's entries and the tool's
 * sources, the add-on's as a local package whose executor is the step.
 */
export function base(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-check-')));
  mkdirSync(join(dir, 'node_modules'));
  for (const name of readdirSync(join(ROOT, 'node_modules')))
    if (CACHES.has(name)) mkdirSync(join(dir, 'node_modules', name));
    else
      symlinkSync(
        join(ROOT, 'node_modules', name),
        join(dir, 'node_modules', name),
      );
  for (const [from, to] of [
    [CORE, 'alibi'],
    [SOURCE, 'alibi-angular'],
  ] as const) {
    mkdirSync(join(dir, to));
    for (const name of readdirSync(from))
      if (name.endsWith('.ts') && !/\.(spec|support)\.ts$/.test(name)) {
        const text = readFileSync(join(from, name), 'utf8');
        if (!text.includes(ENTRY))
          copyFileSync(join(from, name), join(dir, to, name));
        else
          writeFileSync(
            join(dir, to, name),
            text.replaceAll(ENTRY, "'../alibi/addon'"),
          );
      }
  }
  const own = JSON.parse(
    readFileSync(join(PACKAGE, 'executors.json'), 'utf8'),
  ) as { executors: Record<string, { implementation: string }> };
  own.executors['unit-test']!.implementation = './executor.ts';
  write(dir, {
    'runner.config.mts': CONFIG,
    'alibi/package.json': json({ name: '@mmstack/alibi', type: 'module' }),
    'alibi-angular/package.json': json({
      name: '@mmstack/alibi-angular',
      type: 'module',
      executors: './executors.json',
    }),
    'alibi-angular/executors.json': json(own),
    'alibi-angular/executor.schema.json': readFileSync(
      join(PACKAGE, 'executor.schema.json'),
      'utf8',
    ),
  });
  return dir;
}

const CONFIG = `import { alibi } from './alibi/plugin';
import { angular } from './alibi-angular/angular';
const spoil = {
  name: 'spoil',
  enforce: 'post' as const,
  transform(code: string, id: string) {
    if (!/\\.spec\\.ts$/.test(id) || !code.includes('toBe(')) return;
    return { code: code.replace('toBe(', 'not.toBe('), map: null };
  },
};
export default {
  plugins: [alibi({ addons: [angular()] }), ...(process.env['ALIBI_K_SPOIL'] === 'result' ? [spoil] : [])],
};
`;

/** The root files of this workspace a copied package needs to build: nx, the tsconfigs, the package lists. */
export function copyPackages(dir: string, packages: string[]) {
  for (const name of readdirSync(ROOT))
    if (
      /^(tsconfig.*\.json|nx\.json|package\.json|pnpm-workspace\.yaml)$/.test(
        name,
      )
    )
      copyFileSync(join(ROOT, name), join(dir, name));
  for (const p of packages) {
    cpSync(join(ROOT, p), join(dir, p), {
      recursive: true,
      filter: (src) => !/[\\/](node_modules|\.[^\\/]*)$/.test(src),
    });
    stepTargets(join(dir, p, 'project.json'));
  }
  const nx = JSON.parse(readFileSync(join(dir, 'nx.json'), 'utf8')) as {
    targetDefaults?: Record<string, unknown>;
  };
  nx.targetDefaults = {
    ...nx.targetDefaults,
    [STEP]: { options: { watch: false } },
  };
  writeFileSync(join(dir, 'nx.json'), json(nx));
}

/** The copied project's test target is the step, whatever this workspace wires it to, and `plain` the Angular builder's own. */
function stepTargets(file: string) {
  if (!existsSync(file)) return;
  const project = JSON.parse(readFileSync(file, 'utf8')) as {
    targets?: Record<string, { executor?: string }>;
  };
  const targets = project.targets;
  const test = targets?.['test'];
  if (test?.executor === undefined || !test.executor.endsWith(':unit-test'))
    return;
  targets!['test'] = { ...test, executor: STEP };
  targets!['plain'] = { ...test, executor: '@nx/angular:unit-test' };
  writeFileSync(file, json(project));
}

export type Result = { state: string; errors: string[]; cached: boolean };

export type Ran = {
  code: number | null;
  text: string;
  tests: Map<string, Result>;
  ran: string[];
  ms: number;
};

let reports = 0;

/** One run through nx's own binary: of the step with the tool, or a full run of the Angular builder without it. */
export function run(
  dir: string,
  project: string,
  tool: boolean,
  env: Record<string, string> = {},
  extra: string[] = [],
): Ran {
  const out = join(dir, `report-${++reports}.json`);
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(
      ([k]) =>
        !k.startsWith('VITEST') && !k.startsWith('NX_') && k !== 'NODE_OPTIONS',
    ),
  );
  const t0 = performance.now();
  const got = spawnSync(
    '/usr/bin/perl',
    [
      '-e',
      'alarm shift; exec @ARGV',
      '300',
      join(dir, 'node_modules/.bin/nx'),
      'run',
      `${project}:${tool ? 'test' : 'plain'}`,
      ...(tool ? ['--runnerConfig=runner.config.mts'] : []),
      '--isolate=true',
      '--outputStyle=stream',
      '--reporters=default',
      '--reporters=json',
      `--outputFile=${out}`,
      ...extra,
    ],
    {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...inherited,
        NX_DAEMON: 'false',
        NX_NO_CLOUD: 'true',
        NX_SKIP_NX_CACHE: 'true',
        NX_TUI: 'false',
        CI: 'true',
        NX_CACHE_DIRECTORY: join(dir, '.nx-cache'),
        NX_WORKSPACE_DATA_DIRECTORY: join(dir, '.nx-data'),
        ...env,
      },
    },
  );
  const ms = performance.now() - t0;
  const text = `${got.stdout}${got.stderr}`.replace(COLOR, '');
  const tests: Ran['tests'] = new Map();
  if (existsSync(out)) {
    const report = JSON.parse(readFileSync(out, 'utf8')) as {
      testResults: {
        name: string;
        status: string;
        message?: string;
        assertionResults: {
          fullName: string;
          status: string;
          failureMessages?: string[];
          meta?: { alibi?: { cached?: boolean } };
        }[];
      }[];
    };
    for (const f of report.testResults) {
      const file = f.name.slice(dir.length + 1);
      if (f.message)
        tests.set(`${file} (file)`, {
          state: f.status,
          errors: [f.message.replace(COLOR, '').split('\n')[0]!],
          cached: false,
        });
      for (const a of f.assertionResults) {
        let k = `${file} > ${a.fullName}`;
        for (let n = 1; tests.has(k); n++) k = `${file} > ${a.fullName} #${n}`;
        tests.set(k, {
          state: a.status,
          errors: (a.failureMessages ?? []).map(
            (m) => m.replace(COLOR, '').split('\n')[0]!,
          ),
          cached: a.meta?.alibi?.cached === true,
        });
      }
    }
  }
  const ran = [...tests].filter(([, t]) => !t.cached).map(([n]) => n);
  return { code: got.status, text, tests, ran: ran.sort(), ms };
}

/** Every test whose state or error messages differ between the two runs, one line each. */
export function differ(tool: Ran, full: Ran): string[] {
  const out: string[] = [];
  const shown = (r: Result | undefined) =>
    r === undefined ? 'absent' : `${r.state} ${JSON.stringify(r.errors)}`;
  for (const k of new Set([...tool.tests.keys(), ...full.tests.keys()])) {
    const a = tool.tests.get(k);
    const b = full.tests.get(k);
    if (shown(a) !== shown(b))
      out.push(
        `${k}: tool ${shown(a)}${a?.cached ? ' (from the store)' : ''} | full ${shown(b)}`,
      );
  }
  return out.sort();
}

/** The tests whose result moved from one run to the next: what an edit changed. */
export function moved(before: Ran, after: Ran): string[] {
  const shown = (r: Result | undefined) =>
    r === undefined ? 'absent' : `${r.state} ${JSON.stringify(r.errors)}`;
  return [...new Set([...before.tests.keys(), ...after.tests.keys()])]
    .filter((k) => shown(before.tests.get(k)) !== shown(after.tests.get(k)))
    .sort();
}

export function edit(dir: string, path: string, from: string, to: string) {
  const file = join(dir, path);
  const text = readFileSync(file, 'utf8');
  if (!text.includes(from)) throw new Error(`${from} is not in ${path}`);
  writeFileSync(file, text.replace(from, to));
}

export type Breakable = { file: string; line: number; broken: string };

/**
 * Every function of a source file that has a body, each with the file's text where its body throws as its
 * first step while the rest stays reachable, so the build's type check and the names it keeps are unmoved.
 */
export function breakables(file: string, text: string): Breakable[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const THROW = "if (Date.now()) throw new Error('broken');";
  const out: Breakable[] = [];
  const visit = (n: ts.Node) => {
    if (
      (ts.isFunctionDeclaration(n) ||
        ts.isFunctionExpression(n) ||
        ts.isArrowFunction(n) ||
        ts.isMethodDeclaration(n) ||
        ts.isConstructorDeclaration(n) ||
        ts.isGetAccessorDeclaration(n) ||
        ts.isSetAccessorDeclaration(n)) &&
      n.body
    ) {
      const body = n.body;
      const start = body.getStart(sf);
      let broken: string;
      if (ts.isBlock(body)) {
        let at = start + 1;
        for (const s of body.statements)
          if (ts.isExpressionStatement(s) && ts.isStringLiteral(s.expression))
            at = s.end;
          else break;
        broken = `${text.slice(0, at)} ${THROW} ${text.slice(at)}`;
      } else
        broken = `${text.slice(0, start)}{ ${THROW} return (${text.slice(start, body.end)}); }${text.slice(body.end)}`;
      out.push({
        file,
        line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1,
        broken,
      });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** A seeded sample of `n` items, in their order. */
export function sample<T>(xs: T[], n: number, seed: number): T[] {
  if (xs.length <= n) return xs;
  let s = seed >>> 0 || 1;
  const rnd = () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 2 ** 32;
  };
  return xs
    .map((x, i) => ({ x, i, k: rnd() }))
    .sort((a, b) => a.k - b.k)
    .slice(0, n)
    .sort((a, b) => a.i - b.i)
    .map((e) => e.x);
}
