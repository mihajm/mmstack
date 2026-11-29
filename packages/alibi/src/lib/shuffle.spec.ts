import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Writable } from 'node:stream';
import { createVitest } from 'vitest/node';
import type { InlineConfig } from 'vitest/node';
import { alibi, type AlibiPlugin } from './plugin';
import { record, why, type Result } from './record';
import { recording, type Recording } from './recording';

const MODULES = resolve(import.meta.dirname, '../../../../node_modules');

const HELPER = [
  "import { describe, it } from 'vitest';",
  'export function shuffled(name: string) {',
  "  describe.shuffle(name, () => { it('h', () => {}); });",
  '}',
  '',
].join('\n');

const SUITES = [
  "import { describe, it } from 'vitest';",
  "describe.shuffle('chain', () => { it('c', () => {}); });",
  "describe('in place', { shuffle: true }, () => { it('i', () => {}); });",
  "describe.shuffle('outer', () => {",
  "  describe('inner', () => { it('nest', () => {}); });",
  "  describe('off', { shuffle: false }, () => { it('off', () => {}); });",
  '});',
  "describe.concurrent.shuffle('conc', () => { it('cc', () => {}); });",
  "describe('plain', () => { it('p', () => {}); });",
  "it('top', () => {});",
  '',
].join('\n');

const HELPED = [
  "import { it } from 'vitest';",
  "import { shuffled } from './helper';",
  "shuffled('helper');",
  "it('top', () => {});",
  '',
].join('\n');

const NAMED = [
  "import { describe, it } from 'vitest';",
  'const opts = { shuffle: true };',
  "describe('by name', opts, () => { it('n', () => {}); });",
  "it('top', () => {});",
  '',
].join('\n');

const FILES: Record<string, string> = {
  'helper.ts': HELPER,
  'suites.spec.ts': SUITES,
  'helped.spec.ts': HELPED,
  'named.spec.ts': NAMED,
};

class Sink extends Writable {
  override _write(_chunk: Buffer, _e: string, done: () => void) {
    done();
  }
}

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), 'alibi-shuffle-'));
  mkdirSync(join(dir, 'node_modules'));
  for (const name of readdirSync(MODULES))
    if (!name.startsWith('.') || name === '.bin' || name === '.pnpm')
      symlinkSync(join(MODULES, name), join(dir, 'node_modules', name));
  for (const [path, text] of Object.entries(FILES))
    writeFileSync(join(dir, path), text);
  return dir;
}

let runs = 0;

async function run(dir: string, test: InlineConfig = {}): Promise<AlibiPlugin> {
  const n = ++runs;
  const plugin = alibi({ internalRecordOnly: true });
  const stdout = new Sink();
  const exitCode = process.exitCode;
  const v = await createVitest(
    { root: dir, config: false, watch: false, reporters: ['default'] },
    {
      plugins: [plugin],
      cacheDir: join(dir, `.vite${n}`),
      logLevel: 'silent',
      test: {
        include: ['**/*.spec.ts'],
        fsModuleCache: false,
        maxWorkers: 1,
        pool: 'threads',
        ...test,
      },
    },
    { stdout, stderr: stdout },
  );
  try {
    await v.start();
  } finally {
    await v.close();
    process.exitCode = exitCode;
  }
  return plugin;
}

function recordings(plugin: AlibiPlugin): Map<string, Recording> {
  const t = plugin.tree();
  const out = new Map<string, Recording>();
  if (t === undefined) return out;
  for (const a of plugin.arrivals)
    if (a.recording !== undefined)
      out.set(a.key, recording(t, a.key, a.recording, a.windows, a.text));
  return out;
}

const PASS: Result = { state: 'pass', errors: [] };

/** Each test's name in the file and whether its recording carries the runner's word. */
const words = (r: Recording | undefined) =>
  Object.fromEntries(
    Object.entries(r?.tests ?? {}).map(([id, t]) => [id, t.shuffled === true]),
  );

describe(
  'a suite that shuffles, as the installed vitest says it',
  { timeout: 120_000 },
  () => {
    let dir = '';
    let plain: AlibiPlugin;
    let seeded: AlibiPlugin;

    beforeAll(async () => {
      dir = project();
      plain = await run(dir);
      seeded = await run(dir, { sequence: { shuffle: true } });
    });

    it('every test in a suite that shuffles carries it, through any shape; a test outside does not', () => {
      const recs = recordings(plain);
      expect(words(recs.get('suites.spec.ts'))).toEqual({
        'chain > c': true,
        'in place > i': true,
        'outer > inner > nest': true,
        'outer > off > off': true,
        'conc > cc': true,
        'plain > p': false,
        top: false,
      });
      expect(words(recs.get('helped.spec.ts'))).toEqual({
        'helper > h~0': true,
        top: false,
      });
      expect(
        recs
          .get('helped.spec.ts')!
          .fns.some((u) => u.startsWith('fn:helper.ts#')),
      ).toBe(true);
      expect(words(recs.get('named.spec.ts'))).toEqual({
        'by name > n~0': true,
        top: false,
      });
    });

    it('the record keeps it and `why` gives each such test the reason `shuffled`', () => {
      const t = plain.tree()!;
      const recs = recordings(plain);
      const decided = (spec: string) => {
        const r = recs.get(spec)!;
        const results = new Map(r.order.map((id) => [id, PASS]));
        const rec = record(t, spec, r, results, undefined, 1, {
          run: 'full',
          pin: false,
        });
        return { rec, d: why(t, spec, rec) };
      };
      const suites = decided('suites.spec.ts');
      expect(suites.rec.tests['chain > c']?.shuffled).toBe(true);
      expect(suites.rec.tests['top']).not.toHaveProperty('shuffled');
      expect(suites.d).toEqual({
        reasons: {
          'chain > c': [{ kind: 'shuffled' }],
          'in place > i': [{ kind: 'shuffled' }],
          'outer > inner > nest': [{ kind: 'shuffled' }],
          'outer > off > off': [{ kind: 'shuffled' }],
          'conc > cc': [{ kind: 'shuffled' }],
        },
        gone: [],
        fresh: [],
        stale: [],
      });
      for (const [spec, id] of [
        ['helped.spec.ts', 'helper > h~0'],
        ['named.spec.ts', 'by name > n~0'],
      ] as const) {
        const { rec, d } = decided(spec);
        expect(rec.tests[id]?.shuffled).toBe(true);
        expect(rec.tests['top']).not.toHaveProperty('shuffled');
        if ('file' in d) throw new Error(`${spec} decided as a whole file`);
        expect(d.reasons[id]).toEqual([{ kind: 'shuffled' }]);
        expect(d.reasons['top']).not.toEqual([{ kind: 'shuffled' }]);
      }
    });

    it('with `sequence.shuffle` in the config every suite says so, and no test carries it: the environment key holds that', () => {
      for (const r of recordings(seeded).values())
        expect(Object.values(words(r)).some(Boolean)).toBe(false);
      expect(recordings(seeded).size).toBe(3);
    });
  },
);
