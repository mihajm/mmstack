import {
  copyFileSync,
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
import { dirname, join, relative, resolve } from 'node:path';
import { CORE_ENTRIES, storeDir, type Io } from '@mmstack/alibi/addon';
import { toolFiles, main } from '@mmstack/alibi/testing';
import { angular } from './angular';
import * as executor from './executor';

vi.mock('./executor', async (load) => {
  const real = await load<typeof executor>();
  return { ...real, before: vi.fn(real.before) };
});

const MODULES = resolve(import.meta.dirname, '../../../../node_modules');
const SOURCE = import.meta.dirname;
const CORE = resolve(import.meta.dirname, '../../../alibi/src/lib');
const ENTRY = "'@mmstack/alibi/addon'";

type Files = Record<string, string>;

/** Copies the files `entries` reach from `from` into `to`; an import of the core's entry points at `core`'s `addon`. */
function copyTool(
  from: string,
  entries: readonly string[],
  to: string,
  core: string,
) {
  const tool = toolFiles(from, entries);
  for (const file of typeof tool === 'string' ? [] : tool) {
    const at = join(to, relative(from, file));
    mkdirSync(dirname(at), { recursive: true });
    const text = readFileSync(file, 'utf8');
    if (!text.includes(ENTRY)) copyFileSync(file, at);
    else
      writeFileSync(
        at,
        text.replaceAll(
          ENTRY,
          `'${relative(dirname(at), join(core, 'addon'))}'`,
        ),
      );
  }
}

/**
 * A project in a fresh folder with a real `node_modules` of links, the core's sources copied into `alibi/lib/`, the
 * addon's into `alibi-angular/lib/`, and a config file that uses the copied tool.
 */
function project(files: (copied: { angular: string }) => Files): {
  dir: string;
  log: string;
} {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-cli-')));
  mkdirSync(join(dir, 'node_modules'));
  for (const name of readdirSync(MODULES))
    if (!name.startsWith('.') || name === '.bin' || name === '.pnpm')
      symlinkSync(join(MODULES, name), join(dir, 'node_modules', name));
  const core = join(dir, 'alibi/lib');
  copyTool(CORE, CORE_ENTRIES, core, core);
  copyTool(
    SOURCE,
    angular().tool?.entries ?? [],
    join(dir, 'alibi-angular/lib'),
    core,
  );
  const log = `${dir}.log`;
  writeFileSync(log, '');
  const all: Files = {
    'package.json': '{ "type": "module" }\n',
    'vitest.config.mjs': `import { alibi } from ${JSON.stringify(join(core, 'plugin.ts'))};\nexport default { plugins: [alibi()], test: { include: ['**/*.spec.ts'], fsModuleCache: false, maxWorkers: 2 } };\n`,
    ...files({ angular: join(dir, 'alibi-angular/lib/angular.ts') }),
  };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text.replaceAll('<LOG>', log));
  }
  return { dir, log };
}

const LOG = `import { appendFileSync } from 'node:fs';\nconst log = (s: string) => appendFileSync('<LOG>', \`\${s}\\n\`);\n`;

const LIB = [
  'export function one() { return 1; }',
  'export function two() { return 2; }',
  '',
].join('\n');

const B = `${LOG}import { expect, it } from 'vitest';\nimport { two } from './lib';\nlog('load b');\nit('b two', () => { log('ran b two'); expect(two()).toBe(2); });\n`;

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
  describe('in a project under the Angular builder', () => {
    const builder = (executor = '@mmstack/alibi-angular:unit-test') => {
      const { dir, log } = project((copied) => ({
        'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
        'alibi.config.mjs': `import { angular } from ${JSON.stringify(copied.angular)};\nexport default { addons: [angular()] };\n`,
        'nx.json': '{}\n',
        'tsconfig.base.json': '{ "compilerOptions": {} }\n',
        'packages/p/project.json': JSON.stringify({
          name: 'p',
          sourceRoot: 'packages/p/src',
          targets: {
            test: { executor, options: { isolate: true } },
          },
        }),
        'packages/p/tsconfig.spec.json':
          '{ "extends": "../../tsconfig.base.json" }\n',
        'packages/p/src/lib.ts': LIB,
        'packages/p/src/b.spec.ts': B,
      }));
      return { dir, log, folder: join(dir, 'packages/p') };
    };

    it('why, before any run the step started: every file runs, and why', async () => {
      const { folder, log } = builder();
      const got = await why(folder, log);
      expect(got).toEqual({
        code: 0,
        out: [
          '|p| src/b.spec.ts: every test runs',
          '  no run this step started was kept for the project yet, so nothing is decided before the build',
          'the environment of the last run is not compared here: a variable it read by name that differs when the tests run changes this',
        ],
        err: [],
      });
    });

    it('why, for a target on the builder itself: every file runs, because no step starts that run', async () => {
      const { folder, log } = builder('@nx/angular:unit-test');
      const got = await why(folder, log);
      expect(got).toEqual({
        code: 0,
        out: [
          '|p| src/b.spec.ts: every test runs',
          `  project "p" runs under the Angular builder started directly, not through @mmstack/alibi-angular:unit-test, so alibi can't see the options it was given`,
        ],
        err: [],
      });
    });

    it('why, for a file whose environment changed in a part of the addon: the part in the addon words', async () => {
      const { folder } = builder();
      vi.mocked(executor.before).mockResolvedValueOnce({
        kind: 'build',
        files: [
          {
            project: 'p',
            moduleId: join(folder, 'src/b.spec.ts'),
            plan: { run: 'full', why: { file: [{ kind: 'environment' }] } },
            entry: undefined,
            shares: false,
            env: ['addon angular: layout'],
          },
        ],
      } as never);
      const out: string[] = [];
      const code = await angular().platform!.cli!('why', [], folder, {
        out: (l) => void out.push(l),
        err: (l) => void out.push(`error: ${l}`),
      });
      expect(code).toBe(0);
      expect(out).toEqual([
        '|p| src/b.spec.ts: every test runs',
        '  the environment changed: the layout of the build: the spec files and what each reaches',
        'the environment of the last run is not compared here: a variable it read by name that differs when the tests run changes this',
      ]);
    });

    it('doctor: says in one line that it cannot examine the project, exit 1', async () => {
      const { folder } = builder();
      const got = await cli(folder, 'doctor', 'src/b.spec.ts');
      expect(got).toEqual({
        code: 1,
        out: [],
        err: [
          'alibi doctor runs spec files in vitest, which project "p" only has inside its build; it cannot examine them',
        ],
      });
    });
  });
});
