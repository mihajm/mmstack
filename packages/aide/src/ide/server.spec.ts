// The MCP server end to end over stdio: initialize, tools/list, and each tool on a fixture copy.
import { spawn } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { copyFixture, strays } from './testing.ts';

let work: string;
const ws = () => join(work, 'ws');

/** Starts the server, sends the lines, collects one reply per request, stops it. */
const talk = (requests: readonly Record<string, unknown>[]) =>
  new Promise<Record<number, { result?: Record<string, unknown> }>>((done) => {
    const config = join(work, 'ide.json');
    const child = spawn(
      'node',
      [
        join(import.meta.dirname, 'server.ts'),
        '--config',
        config,
        '--cache',
        join(work, 'cache'),
      ],
      {
        cwd: ws(),
        env: { ...process.env, CLAUDE_PROJECT_DIR: work },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    const replies: Record<number, { result?: Record<string, unknown> }> = {};
    const want = requests.filter((r) => r['id'] !== undefined).length;
    let out = '';
    child.stdout.on('data', (chunk) => {
      out += chunk.toString();
      const lines = out.split('\n');
      out = lines.pop() ?? '';
      for (const line of lines) {
        const m = JSON.parse(line) as {
          id: number;
          result?: Record<string, unknown>;
        };
        replies[m.id] = m;
      }
      if (Object.keys(replies).length >= want) child.kill();
    });
    child.on('close', () => done(replies));
    for (const r of requests)
      child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', ...r })}\n`);
  });

const textOf = (reply: { result?: Record<string, unknown> } | undefined) =>
  ((reply?.result?.['content'] as { text: string }[] | undefined)?.[0]?.text ??
    '') as string;

beforeAll(() => {
  work = copyFixture();
  writeFileSync(
    join(work, 'ide.json'),
    JSON.stringify({
      root: 'ws',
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

const call = (id: number, name: string, args: Record<string, unknown>) => ({
  id,
  method: 'tools/call',
  params: { name, arguments: args },
});

describe('aide-ide server', () => {
  it('lists its tools and answers each', async () => {
    const first = await talk([
      {
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18' },
      },
      { method: 'notifications/initialized' },
      { id: 2, method: 'tools/list' },
      call(3, 'reset_baseline', { session: 'm1' }),
    ]);
    expect(
      (first[1]?.result?.['serverInfo'] as { name?: string } | undefined)?.name,
    ).toBe('aide-ide');
    const names = (
      (first[2]?.result?.['tools'] ?? []) as { name: string }[]
    ).map((t) => t.name);
    expect(names).toEqual([
      'target',
      'diagnostics',
      'reset_baseline',
      'rename',
      'move_file',
    ]);
    expect(textOf(first[3])).toContain('one: baseline reset, 1 errors');
    writeFileSync(
      join(ws(), 'one/src/count.ts'),
      'export const makeCount = (): string => "";\n',
    );
    const second = await talk([
      call(4, 'diagnostics', { session: 'm1', files: ['one/src/count.ts'] }),
      call(5, 'rename', {
        file: 'one/src/answer.ts',
        name: 'reply',
        newName: 'x',
        dryRun: true,
      }),
      call(6, 'move_file', { from: 'one/src/nope.ts', to: 'one/src/b.ts' }),
    ]);
    expect(textOf(second[4])).toContain('introduced:');
    expect(textOf(second[4])).toContain('two/src/use.ts:3');
    expect(JSON.parse(textOf(second[5]))).toMatchObject({ ok: true });
    expect(second[6]?.result?.['isError']).toBe(true);
  });
});
