import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createVitest } from 'vitest/node';
import { alibi, type Arrival } from './plugin';
import type { AccessEntry } from './recorder';

const MODULES = resolve(import.meta.dirname, '../../../../node_modules');

const HEAD = "import { it, expect, describe, beforeEach } from 'vitest';";

const FILES: Record<string, string> = {
  'next.spec.ts': [
    HEAD,
    'let state = 0;',
    'const next = () => state + 1;',
    "it('w', () => { state = 1; });",
    "it('r', () => { state = next(); expect(state).toBe(2); });",
  ].join('\n'),
  'iife.spec.ts': [
    HEAD,
    'let count = 0;',
    "it('w', () => { count = 1; });",
    "it('r', () => { count = (() => count)(); expect(count).toBe(1); });",
  ].join('\n'),
  'and.spec.ts': [
    HEAD,
    'let count = 0;',
    "it('w', () => { count = 1; });",
    "it('r', () => { false && (count = 5); expect(count).toBe(1); });",
  ].join('\n'),
  'cond.spec.ts': [
    HEAD,
    'let count = 0;',
    "it('w', () => { count = 1; });",
    "it('r', () => { true ? 0 : (count = 5); expect(count).toBe(1); });",
  ].join('\n'),
  'boom.spec.ts': [
    HEAD,
    'let count = 0;',
    "const boom = (): number => { throw new Error('no'); };",
    "it('w', () => { count = 1; });",
    "it('r', () => { try { count = boom(); } catch {} expect(count).toBe(1); });",
  ].join('\n'),
  'fixture.spec.ts': [
    HEAD,
    'const make = () => ({ v: 1 });',
    "describe('block', () => {",
    '  let fixture: any;',
    '  beforeEach(() => { fixture = make(); });',
    "  it('r', () => { expect(fixture.v).toBe(1); });",
    '});',
    "describe('arrow', () => {",
    '  let fixture: any;',
    '  beforeEach(() => (fixture = make()));',
    "  it('r', () => { expect(fixture.v).toBe(1); });",
    '});',
    "describe('async', () => {",
    '  let fixture: any;',
    '  beforeEach(async () => { fixture = await make(); });',
    "  it('r', () => { expect(fixture.v).toBe(1); });",
    '});',
  ].join('\n'),
  'seen.spec.ts': [
    HEAD,
    "describe('d', () => {",
    '  let seen = 1;',
    "  it('r', () => { expect(seen).toBe(1); });",
    '});',
  ].join('\n'),
};

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), 'alibi-shared-'));
  mkdirSync(join(dir, 'node_modules'));
  for (const name of readdirSync(MODULES))
    if (name === '.pnpm' || !name.startsWith('.'))
      symlinkSync(join(MODULES, name), join(dir, 'node_modules', name));
  for (const [path, text] of Object.entries(FILES))
    writeFileSync(join(dir, path), text);
  return dir;
}

let arrivals: Arrival[] = [];

beforeAll(async () => {
  const dir = project();
  const plugin = alibi({ internalRecordOnly: true });
  const exitCode = process.exitCode;
  const v = await createVitest(
    { root: dir, config: false, watch: false, reporters: [] },
    {
      plugins: [plugin],
      cacheDir: join(dir, '.vite'),
      logLevel: 'silent',
      test: {
        include: ['*.spec.ts'],
        fsModuleCache: false,
        pool: 'threads',
        maxWorkers: 1,
      },
    },
  );
  try {
    await v.start();
  } finally {
    await v.close();
    process.exitCode = exitCode;
  }
  arrivals = plugin.arrivals;
}, 120_000);

/** What one test's own window holds for a binding: `name` at the module, or the `name` that ends `needle` in a suite body. */
function access(
  file: string,
  path: string[],
  binding: { name: string; needle?: string },
): AccessEntry | undefined {
  const a = arrivals.find((x) => x.key === file);
  const test = a?.recording?.collected.find(
    (c) => c.path.join(' > ') === path.join(' > '),
  );
  if (a === undefined || test === undefined)
    throw new Error(`no test ${path.join(' > ')} in ${file}`);
  const { name, needle } = binding;
  const key =
    needle === undefined
      ? (k: string) => k.endsWith(`#${name}`)
      : (k: string) =>
          k === `${file}:${a.text.indexOf(needle) + needle.lastIndexOf(name)}`;
  return a.windows.get(test.id)?.access.find(([k]) => key(k));
}

describe('a test that reads a binding before it writes it is exposed, under the installed vitest', () => {
  it.each([
    ['next.spec.ts', 'state'],
    ['iife.spec.ts', 'count'],
    ['and.spec.ts', 'count'],
    ['cond.spec.ts', 'count'],
    ['boom.spec.ts', 'count'],
  ])('%s: the reader is exposed', (file, name) => {
    const entry = access(file, ['r'], { name });
    expect(entry?.[1]).toBe(1);
    expect(access(file, ['w'], { name })?.slice(1)).toEqual([0, 1]);
  });

  it.each(['block', 'arrow', 'async'])(
    'a fixture written in beforeEach (%s form) and only read by the test leaves the test not exposed',
    (suite) => {
      const entry = access('fixture.spec.ts', [suite, 'r'], {
        name: 'fixture',
        needle: `describe('${suite}', () => {\n  let fixture`,
      });
      expect(entry).toBeDefined();
      expect(entry?.[1]).toBe(0);
    },
  );

  it('a suite binding that nothing writes is on record as read', () => {
    expect(
      access('seen.spec.ts', ['d', 'r'], {
        name: 'seen',
        needle: 'let seen',
      })?.slice(1),
    ).toEqual([1, 0]);
  });
});
