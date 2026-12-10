// The aide-plan MCP server end to end over stdio, on a throwaway repository.
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  commit,
  dropRepo,
  planRefs,
  guardedAsync,
  makeRepo,
  sh,
} from './testing.ts';

let root: string;
let base: string;

type Reply = { result?: Record<string, unknown>; error?: unknown };

/** Starts the server, sends the lines, collects one reply per request, stops it. */
const talk = (
  requests: readonly Record<string, unknown>[],
  args = ['--repo', root],
) =>
  new Promise<Record<number, Reply>>((done) => {
    const child = spawn(
      'node',
      [join(import.meta.dirname, 'server.ts'), ...args],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    const replies: Record<number, Reply> = {};
    const want = requests.filter((r) => r['id'] !== undefined).length;
    let out = '';
    child.stdout.on('data', (chunk) => {
      out += chunk.toString();
      const lines = out.split('\n');
      out = lines.pop() ?? '';
      for (const line of lines) {
        const m = JSON.parse(line) as { id: number } & Reply;
        replies[m.id] = m;
      }
      if (Object.keys(replies).length >= want) child.kill();
    });
    child.on('close', () => done(replies));
    for (const r of requests)
      child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', ...r })}\n`);
  });

const exitOf = (args: readonly string[]) =>
  new Promise<number | null>((done) => {
    const child = spawn(
      'node',
      [join(import.meta.dirname, 'server.ts'), ...args],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    child.on('close', (code) => done(code));
    child.stdin?.end();
  });

const textOf = (reply: Reply | undefined) =>
  ((reply?.result?.['content'] as { text: string }[] | undefined)?.[0]?.text ??
    '') as string;

const call = (id: number, name: string, args: Record<string, unknown>) => ({
  id,
  method: 'tools/call',
  params: { name, arguments: args },
});

beforeAll(() => {
  root = makeRepo();
  base = commit(root, 'base', { 'libs/table/a.ts': '1\n' });
  commit(root, 'table change', { 'libs/table/a.ts': '2\n' });
  commit(root, 'other', { 'x.ts': '1\n' });
  sh(root, 'branch', 'work', base);
});
afterAll(() => dropRepo(root));

describe('aide-plan server', () => {
  it('lists its tools and answers each', async () => {
    const r = await guardedAsync(root, () =>
      talk([
        {
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-06-18' },
        },
        { method: 'notifications/initialized' },
        { id: 2, method: 'tools/list' },
        call(3, 'plan_open', {
          name: 'p',
          at: base,
          paths: ['libs/table/**'],
          branch: 'work',
        }),
        call(4, 'plan_amend', { name: 'p', plan: 'docs/p.md' }),
        call(5, 'plan_list', {}),
        call(6, 'plan_recheck', { name: 'p' }),
        call(7, 'plan_preview', { base, paths: ['x.ts'] }),
        call(8, 'plan_advance', { name: 'p', to: 'develop' }),
        call(9, 'plan_open', { name: 'bad/name' }),
        call(10, 'plan_close', { name: 'p' }),
      ]),
    );
    expect(
      (r[1]?.result?.['serverInfo'] as { name?: string } | undefined)?.name,
    ).toBe('aide-plan');
    const names = ((r[2]?.result?.['tools'] ?? []) as { name: string }[]).map(
      (t) => t.name,
    );
    expect(names).toEqual([
      'plan_open',
      'plan_amend',
      'plan_list',
      'plan_recheck',
      'plan_advance',
      'plan_close',
      'plan_preview',
    ]);
    expect(textOf(r[3])).toContain('opened p at');
    expect(textOf(r[4])).toContain('plan: docs/p.md');
    expect(textOf(r[5])).toContain(
      'develop is 2 commits ahead, 1 touch the footprint',
    );
    expect(textOf(r[6])).toContain('table change');
    expect(textOf(r[7])).toContain('1 of them touch the footprint');
    expect(textOf(r[7])).toContain('other');
    expect(textOf(r[8])).toContain('advanced p');
    expect(r[9]?.result?.['isError']).toBe(true);
    expect(textOf(r[9])).toContain('contains a slash');
    expect(textOf(r[10])).toContain('closed p');
    expect(planRefs(root)).toEqual([]);
  });
  it('refuses to start without an absolute --repo', async () => {
    expect(await exitOf([])).toBe(2);
    expect(await exitOf(['--repo', 'some/where'])).toBe(2);
  });
});
