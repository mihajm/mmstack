// Target roots end to end, through the hook processes and the MCP server: an edit outside the
// target prints one line once; AIDE_IDE_ROOT sets the target; the target tool switches it; rename
// refuses a file outside the target.
import { spawn, spawnSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rename } from './refactor.ts';
import { knownRoots } from './target.ts';
import { addWorktree, copyFixture, fixtureConfig, strays } from './testing.ts';
import { readStatus } from './warm.ts';

let work: string;
let main: string;
let wt: string;
let configPath: string;

const hook = (
  kind: 'pre' | 'post',
  session: string,
  file: string,
  env: Record<string, string> = {},
) => {
  const input = JSON.stringify({
    session_id: session,
    cwd: main,
    hook_event_name: kind === 'pre' ? 'PreToolUse' : 'PostToolUse',
    tool_name: 'Edit',
    tool_input: { file_path: file },
  });
  const args = [
    join(import.meta.dirname, `hook-${kind}.ts`),
    '--config',
    configPath,
    '--cache',
    join(work, 'cache'),
  ];
  const got = spawnSync('node', args, {
    encoding: 'utf8',
    input,
    timeout: 30_000,
    env: { ...process.env, ...env },
  });
  return got.stdout
    ? (
        JSON.parse(got.stdout) as {
          hookSpecificOutput: { additionalContext: string };
        }
      ).hookSpecificOutput.additionalContext
    : '';
};

beforeAll(() => {
  work = copyFixture();
  main = join(work, 'ws');
  wt = addWorktree(work);
  configPath = join(work, 'ide.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      root: main,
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

describe('target roots through the hooks', () => {
  it('first edit in the worktree targets it; an edit in the main checkout gets one line, once', () => {
    expect(hook('pre', 'r1', join(wt, 'one/src/count.ts'))).toBe('');
    expect(hook('post', 'r1', join(wt, 'one/src/count.ts'))).toBe('');
    expect(hook('pre', 'r1', join(main, 'one/src/count.ts'))).toBe('');
    const line = hook('post', 'r1', join(main, 'one/src/count.ts'));
    expect(line.split('\n')).toHaveLength(1);
    expect(line).toContain(
      `is in root ${main}, not this session's target ${wt}`,
    );
    expect(line).toContain('target tool');
    expect(hook('post', 'r1', join(main, 'two/src/use.ts'))).toBe('');
  });

  it('AIDE_IDE_ROOT targets the worktree before any edit', () => {
    const env = { AIDE_IDE_ROOT: wt };
    expect(hook('pre', 'r2', join(main, 'one/src/count.ts'), env)).toBe('');
    expect(hook('post', 'r2', join(main, 'one/src/count.ts'), env)).toContain(
      `target ${wt}`,
    );
  });
});

describe('target tool and rename', () => {
  it('switches the target, then diagnostics and rename act on it', async () => {
    const child = spawn(
      'node',
      [
        join(import.meta.dirname, 'server.ts'),
        '--config',
        configPath,
        '--cache',
        join(work, 'cache'),
      ],
      { cwd: main, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    const replies: Record<number, string> = {};
    let out = '';
    const done = new Promise<void>((resolveDone) => {
      child.stdout.on('data', (chunk) => {
        out += chunk.toString();
        const lines = out.split('\n');
        out = lines.pop() ?? '';
        for (const l of lines) {
          const m = JSON.parse(l) as {
            id: number;
            result: { content: { text: string }[] };
          };
          replies[m.id] = m.result.content[0]?.text ?? '';
        }
        if (Object.keys(replies).length >= 4) child.kill();
      });
      child.on('close', () => resolveDone());
    });
    const call = (id: number, name: string, args: Record<string, unknown>) =>
      child.stdin?.write(
        `${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: { session: 'r3', ...args } } })}\n`,
      );
    call(1, 'target', {});
    call(2, 'target', { path: join(wt, 'one') });
    call(3, 'reset_baseline', { files: ['one/src/count.ts'] });
    call(4, 'rename', {
      file: join(main, 'one/src/answer.ts'),
      name: 'reply',
      newName: 'x',
      dryRun: true,
    });
    await done;
    expect(replies[1]).toContain(`target: ${main}`);
    expect(replies[1]).toContain(wt);
    expect(replies[2]).toContain(`target: ${wt}`);
    expect(replies[3]).toContain('one: baseline reset');
    expect(replies[4]).toContain('outside the target root');
    // The switch started a warm-up of the new root; wait for it so nothing outlives the test.
    let status = readStatus(join(work, 'cache'), wt);
    for (let i = 0; i < 200 && status?.finishedAt === undefined; i++) {
      // polling
      await new Promise<void>((later) => setTimeout(later, 50));
      status = readStatus(join(work, 'cache'), wt);
    }
    expect(status?.projects.map((p) => p.status)).toEqual(['done', 'done']);
  });

  it('rename refuses a file in a worktree nested inside the target', async () => {
    const config = fixtureConfig(work);
    const roots = knownRoots(config);
    const got = await rename(
      config,
      {
        file: join(wt, 'one/src/answer.ts'),
        name: 'reply',
        newName: 'x',
        dryRun: true,
      },
      roots,
    );
    expect(got).toMatchObject({ ok: false });
  });
});
