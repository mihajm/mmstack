import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ProjectConfig } from './config.ts';
import { extractProject } from './extract.ts';
import type { Facts } from './facts.ts';
import {
  findDeclaration,
  reach,
  references,
  token,
  type ProjectFacts,
} from './queries.ts';
import { makeService, TOOLS } from './service.ts';
import { handler } from './stdio.ts';
import { makeStore } from './store.ts';

const FIXTURES = join(import.meta.dirname, 'fixtures');
const project = (
  name: string,
  exclude: readonly string[] = [],
): ProjectConfig => ({
  name,
  root: join(FIXTURES, name),
  tsconfigs: [join(FIXTURES, name, 'tsconfig.json')],
  exclude,
});
const ALPHA = project('alpha', ['vendor/**']);
const BETA = project('beta');

let alpha: Facts;
let beta: Facts;
let both: ProjectFacts[];
let cacheDir: string;

beforeAll(() => {
  alpha = extractProject(ALPHA);
  beta = extractProject(BETA);
  both = [
    { project: 'alpha', facts: alpha },
    { project: 'beta', facts: beta },
  ];
  cacheDir = mkdtempSync(join(tmpdir(), 'aide-queries-'));
});

afterAll(() => {
  if (cacheDir?.startsWith(join(tmpdir(), 'aide-queries-'))) {
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

const names = (rows: unknown) =>
  (rows as { name: string }[]).map((r) => r.name).toSorted();

describe('extraction on the fixtures', () => {
  it('keeps only own source: no vendor, build output or worktree files', () => {
    expect(alpha.sources).toEqual([
      'packages/kit/src/lib/widgets/widget.ts',
      'src/index.ts',
      'src/shapes/circle.ts',
      'src/shapes/square.ts',
      'src/tokens/greeting.ts',
    ]);
    expect(JSON.stringify(alpha)).not.toMatch(
      /ghost|\.claude|generated\.ts|vendor\//,
    );
    expect(alpha.meta.diagnostics).toEqual([]);
  });
});

describe('find_declaration', () => {
  it('finds a name in every project that declares it, each row with its project', () => {
    expect(findDeclaration(both, { name: 'makeCircle' })).toEqual([
      expect.objectContaining({
        project: 'alpha',
        file: 'src/shapes/circle.ts',
        kind: 'function',
      }),
      expect.objectContaining({
        project: 'beta',
        file: 'src/shapes.ts',
        exported: true,
      }),
    ]);
    expect(findDeclaration(both, { name: 'ghost' })).toEqual([]);
  });
});

describe('references', () => {
  it('returns the candidates when a name is declared in several projects', () => {
    const r = references(both, { name: 'makeCircle' });
    expect(r).toMatchObject({ error: expect.stringMatching(/2 declarations/) });
    expect(
      (r as { candidates: readonly { project: string }[] }).candidates.map(
        (c) => c.project,
      ),
    ).toEqual(['alpha', 'beta']);
  });

  it('answers within the one project that declares it', () => {
    expect(references([both[1]!], { name: 'makeCircle' })).toEqual([
      expect.objectContaining({ project: 'beta', name: 'run', use: 'runtime' }),
    ]);
    expect(
      references(both, { name: 'makeCircle', file: 'src/shapes/circle.ts' }),
    ).toEqual([
      expect.objectContaining({
        project: 'alpha',
        name: 'report',
        part: 'alpha:(entry)',
      }),
    ]);
  });

  it('keeps runtime and type-only uses apart, in both directions', () => {
    expect(
      names(references(both, { name: 'Circle', mode: 'type-only' })),
    ).toEqual(['area', 'inscribed', 'makeCircle']);
    expect(references(both, { name: 'Circle', mode: 'runtime' })).toEqual([]);
    expect(
      names(references(both, { name: 'area', direction: 'uses' })),
    ).toEqual(['Circle', 'PI']);
    expect(names(references(both, { name: 'PI' }))).toEqual(['area', 'widget']);
  });

  it('does not see excluded declarations', () => {
    expect(references(both, { name: 'stamp' })).toMatchObject({
      error: /no top-level/,
    });
    expect(
      names(references(both, { name: 'report', direction: 'uses' })),
    ).toEqual(['inscribed', 'makeCircle']);
  });
});

describe('reach', () => {
  it('walks users at every depth and counts per part', () => {
    expect(reach(both, { name: 'PI' })).toEqual({
      project: 'alpha',
      declarations: 4,
      parts: {
        'alpha:shapes': 2,
        'packages/kit:widgets': 1,
        'alpha:(entry)': 1,
      },
      boundaries: [],
      unlisted: 0,
      rows: [
        {
          project: 'alpha',
          name: 'area',
          exported: true,
          part: 'alpha:shapes',
          file: 'src/shapes/circle.ts',
          depth: 1,
          via: 'src/shapes/circle.ts::PI',
        },
        {
          project: 'alpha',
          name: 'widget',
          exported: true,
          part: 'packages/kit:widgets',
          file: 'packages/kit/src/lib/widgets/widget.ts',
          depth: 1,
          via: 'src/shapes/circle.ts::PI',
        },
        {
          project: 'alpha',
          name: 'inscribed',
          exported: true,
          part: 'alpha:shapes',
          file: 'src/shapes/square.ts',
          depth: 2,
          via: 'src/shapes/circle.ts::area',
        },
        {
          project: 'alpha',
          name: 'report',
          exported: true,
          part: 'alpha:(entry)',
          file: 'src/index.ts',
          depth: 3,
          via: 'src/shapes/square.ts::inscribed',
        },
      ],
    });
  });

  it('follows uses, and type-only edges only when asked', () => {
    expect(
      names(
        (
          reach(both, { name: 'report', direction: 'uses' }) as {
            rows: unknown;
          }
        ).rows,
      ),
    ).toEqual(['PI', 'area', 'inscribed', 'makeCircle']);
    const any = reach(both, { name: 'report', direction: 'uses', mode: 'any' });
    expect(names((any as { rows: unknown }).rows)).toContain('Circle');
  });
});

describe('token', () => {
  it('lists providers and injectors with their declarations', () => {
    expect(token(both, { name: 'GREETING' })).toEqual([
      {
        project: 'alpha',
        name: 'GREETING',
        declaredIn: 'src/tokens/greeting.ts',
        providers: [
          {
            declaration: 'GREETING_PROVIDERS',
            part: 'alpha:tokens',
            file: 'src/tokens/greeting.ts',
            kind: 'value',
            multi: false,
          },
        ],
        injectors: [
          {
            declaration: 'greet',
            part: 'alpha:tokens',
            file: 'src/tokens/greeting.ts',
          },
        ],
      },
    ]);
    expect(token(both, { name: 'NOPE' })).toMatchObject({
      error: /no injected/,
    });
  });
});

const call = (tool: string, args: Record<string, unknown>) => {
  const service = makeService(() => [ALPHA, BETA], makeStore({ cacheDir }));
  return service.call(tool, args);
};

describe('the server', () => {
  it('says how fresh each project is, and filters by project', () => {
    const first = JSON.parse(
      call('find_declaration', { name: 'makeCircle', project: 'beta' }).text,
    );
    expect(first.result).toEqual([
      expect.objectContaining({ project: 'beta' }),
    ]);
    expect(first.facts).toEqual([
      expect.objectContaining({
        project: 'beta',
        refreshed: true,
        reason: 'no facts yet',
      }),
    ]);
    const again = JSON.parse(
      call('find_declaration', { name: 'makeCircle' }).text,
    );
    expect(again.result.map((r: { project: string }) => r.project)).toEqual([
      'alpha',
      'beta',
    ]);
    const betaRow = again.facts.find(
      (f: { project: string }) => f.project === 'beta',
    );
    expect(betaRow).toMatchObject({
      refreshed: false,
      extractedAt: first.facts[0].extractedAt,
    });
  });

  it('refreshes on request and says what the refresh did', () => {
    const full = JSON.parse(
      call('refresh', { project: 'alpha', full: true }).text,
    );
    expect(full.result).toBe('refreshed');
    expect(full.facts).toEqual([
      expect.objectContaining({
        project: 'alpha',
        refreshed: true,
        mode: 'full',
        files: 5,
      }),
    ]);
    expect(full.facts[0].ms).toEqual(expect.any(Number));
    const again = JSON.parse(call('refresh', { project: 'alpha' }).text);
    expect(again.facts[0]).toMatchObject({ refreshed: false });
    expect(again.facts[0].mode).toBeUndefined();
  });

  it('reports unknown projects and missing names as errors', () => {
    expect(call('reach', { name: 'PI', project: 'nope' })).toMatchObject({
      isError: true,
    });
    expect(call('reach', {})).toMatchObject({ isError: true });
    expect(call('references', { name: 'makeCircle' }).isError).toBe(true);
  });

  it('speaks MCP over JSON-RPC lines', () => {
    const service = makeService(() => [ALPHA], makeStore({ cacheDir }));
    const handle = handler({
      name: 'aide-queries',
      tools: TOOLS,
      call: service.call,
    });
    expect(
      handle('{"jsonrpc":"2.0","method":"notifications/initialized"}'),
    ).toBeUndefined();
    const list = handle('{"jsonrpc":"2.0","id":1,"method":"tools/list"}') as {
      result: { tools: { name: string }[] };
    };
    expect(list.result.tools.map((t) => t.name)).toEqual([
      'find_declaration',
      'references',
      'reach',
      'refresh',
      'token',
    ]);
    const reply = handle(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'token', arguments: { name: 'GREETING' } },
      }),
    ) as { result: { content: { text: string }[]; isError: boolean } };
    expect(reply.result.isError).toBe(false);
    expect(JSON.parse(reply.result.content[0]!.text).result[0].project).toBe(
      'alpha',
    );
    expect(handle('not json')).toMatchObject({ error: { code: -32700 } });
  });
});
