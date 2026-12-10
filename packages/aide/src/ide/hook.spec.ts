// The hook clients as processes, fed recorded hook inputs: the before-edit client prints nothing and
// takes the baseline; the after-edit client returns the contract's JSON shape, or nothing; both stay
// quiet past their budget and leave no compiler behind.
import { spawn, spawnSync } from 'node:child_process';
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { copyFixture, strays } from './testing.ts';

let work: string;
let configPath: string;
const ws = () => join(work, 'ws');

const input = (
  kind: 'pre' | 'post',
  session: string,
  file = 'one/src/count.ts',
) =>
  readFileSync(
    join(import.meta.dirname, 'fixtures', 'hooks', `${kind}-edit.json`),
    'utf8',
  )
    .replaceAll('__WS__/one/src/count.ts', `__WS__/${file}`)
    .replaceAll('__WS__', ws())
    .replaceAll('__SESSION__', session);

const hook = (
  kind: 'pre' | 'post',
  session: string,
  budget = 20,
  file?: string,
) => {
  const script = join(import.meta.dirname, `hook-${kind}.ts`);
  const args = [
    script,
    '--config',
    configPath,
    '--cache',
    join(work, 'cache'),
    '--budget',
    String(budget),
  ];
  const got = spawnSync('node', args, {
    encoding: 'utf8',
    input: input(kind, session, file),
    timeout: 30_000,
  });
  return { status: got.status, stdout: got.stdout, stderr: got.stderr };
};

const said = (stdout: string) =>
  (
    JSON.parse(stdout) as {
      hookSpecificOutput: { additionalContext: string };
    }
  ).hookSpecificOutput.additionalContext;

const breakCount = () =>
  writeFileSync(
    join(ws(), 'one/src/count.ts'),
    'export const makeCount = (n: number): string => `${n}`;\n',
  );
const fixCount = () =>
  writeFileSync(
    join(ws(), 'one/src/count.ts'),
    'export const makeCount = (n: number): number => n + 1;\n',
  );

beforeAll(() => {
  work = copyFixture();
  configPath = join(work, 'ide.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      root: ws(),
      projects: [
        { name: 'one', tsconfig: 'one/tsconfig.json' },
        { name: 'two', tsconfig: 'two/tsconfig.json' },
      ],
    }),
  );
});
afterAll(() => {
  expect(strays(work)).toEqual([]);
  rmSync(work, { recursive: true, force: true });
});

const start = (session: string) =>
  new Promise<void>((done) => {
    const script = join(import.meta.dirname, 'hook-pre.ts');
    const child = spawn(
      'node',
      [script, '--config', configPath, '--cache', join(work, 'cache')],
      {
        stdio: ['pipe', 'pipe', 'ignore'],
      },
    );
    child.on('close', () => done());
    child.stdin?.write(input('pre', session));
    child.stdin?.end();
  });

const taken = (session: string) => {
  const dir = join(work, 'cache', 'sessions', session);
  return readdirSync(dir)
    .filter((n) => n !== 'meta.json')
    .toSorted()
    .map(
      (n) =>
        (JSON.parse(readFileSync(join(dir, n), 'utf8')) as { takenAt: number })
          .takenAt,
    );
};

describe('hook clients', () => {
  it('before then after a breaking edit: the delta holds the break, in the contract shape', () => {
    const pre = hook('pre', 'h1');
    expect(pre).toEqual({ status: 0, stdout: '', stderr: '' });
    breakCount();
    const post = hook('post', 'h1');
    expect(post.status).toBe(0);
    const out = JSON.parse(post.stdout) as {
      hookSpecificOutput: { hookEventName: string; additionalContext: string };
    };
    expect(Object.keys(out)).toEqual(['hookSpecificOutput']);
    expect(out.hookSpecificOutput.hookEventName).toBe('PostToolUse');
    expect(out.hookSpecificOutput.additionalContext).toContain(
      'two/src/leaf.ts:4:24 TS2362',
    );
    expect(out.hookSpecificOutput.additionalContext).not.toContain('bad.ts');
    expect(out.hookSpecificOutput.additionalContext).toMatch(
      /^aide-ide: 2 introduced, 0 fixed, 1 unchanged since the session baseline \(.+\); checked with TypeScript \d/,
    );
  });

  it('says so once on the edit that clears the introduced errors, then goes quiet', () => {
    fixCount();
    const cleared = said(hook('post', 'h1').stdout);
    expect(cleared).toMatch(/^aide-ide: 0 introduced, 0 fixed, 1 unchanged/);
    expect(cleared.split('\n')).toHaveLength(1);
    expect(hook('post', 'h1')).toEqual({ status: 0, stdout: '', stderr: '' });
  });

  it('says once per folder that a file is in no listed project, or only pulled in by one', () => {
    mkdirSync(join(ws(), 'three/src'), { recursive: true });
    writeFileSync(
      join(ws(), 'three/tsconfig.json'),
      '{ "include": ["src"] }\n',
    );
    writeFileSync(join(ws(), 'three/src/alone.ts'), 'export const a = 1;\n');
    const alone = said(hook('post', 'h6', 20, 'three/src/alone.ts').stdout);
    expect(alone).toBe(
      'aide-ide: three/src/alone.ts is in no listed project, so this edit was not checked (three has tsconfig.json, none of them in the project list). Said once for this folder.',
    );
    expect(hook('post', 'h6', 20, 'three/src/alone.ts').stdout).toBe('');

    writeFileSync(join(ws(), 'three/src/shared.ts'), 'export const s = 1;\n');
    const local = readFileSync(join(ws(), 'two/src/local.ts'), 'utf8');
    writeFileSync(
      join(ws(), 'two/src/local.ts'),
      `import { s } from '../../three/src/shared';\n${local}export const t = s;\n`,
    );
    hook('pre', 'h7', 20, 'two/src/local.ts');
    hook('pre', 'h7', 20, 'three/src/shared.ts');
    const shared = said(hook('post', 'h7', 20, 'three/src/shared.ts').stdout);
    expect(shared).toBe(
      'aide-ide: shared.ts is checked only through two: three has tsconfig.json, none of them in the project list, so files that only its own projects contain (its specs, for one) are not checked. Said once for this folder.',
    );
    expect(hook('post', 'h7', 20, 'three/src/shared.ts').stdout).toBe('');
    writeFileSync(join(ws(), 'two/src/local.ts'), local);
    rmSync(join(ws(), 'three'), { recursive: true });
  });

  it('without the before-edit run: says the baseline is missing, never reports the break', () => {
    breakCount();
    const post = hook('post', 'h2');
    const text = (
      JSON.parse(post.stdout) as {
        hookSpecificOutput: { additionalContext: string };
      }
    ).hookSpecificOutput.additionalContext;
    expect(text).toContain('baseline missing');
    expect(text).not.toContain('leaf.ts');
    expect(text.split('\n')).toHaveLength(2);
    fixCount();
  });

  it('stays quiet past the budget and leaves nothing running', () => {
    writeFileSync(
      join(ws(), 'one/src/count.ts'),
      'export const makeCount = (n: number): number => n;\n',
    );
    expect(hook('pre', 'h3', 0.001)).toEqual({
      status: 0,
      stdout: '',
      stderr: '',
    });
    const post = hook('post', 'h4', 0.001);
    const text = (
      JSON.parse(post.stdout) as {
        hookSpecificOutput: { additionalContext: string };
      }
    ).hookSpecificOutput.additionalContext;
    expect(text).toMatch(/did not finish|baseline missing/);
    expect(strays(work)).toEqual([]);
  });

  it('ignores other tools, files no project contains, and junk input', () => {
    const other = input('post', 'h5').replace('"Edit"', '"Bash"');
    const elsewhere = input('post', 'h5').replaceAll(
      `${ws()}/one/src/count.ts`,
      '/tmp/x/elsewhere.ts',
    );
    for (const text of [other, elsewhere, 'not json']) {
      const script = join(import.meta.dirname, 'hook-post.ts');
      const got = spawnSync(
        'node',
        [script, '--config', configPath, '--cache', join(work, 'cache')],
        {
          encoding: 'utf8',
          input: text,
          timeout: 30_000,
        },
      );
      expect({ status: got.status, stdout: got.stdout }).toEqual({
        status: 0,
        stdout: '',
      });
    }
  });

  it('two before-edit clients at once share one compiler run per project', async () => {
    writeFileSync(
      join(ws(), 'one/src/count.ts'),
      'export const makeCount = (n: number): number => n - 1;\n',
    );
    await Promise.all([start('c1'), start('c2')]);
    expect(taken('c1')).toHaveLength(2);
    expect(taken('c1')).toEqual(taken('c2'));
  });
});
