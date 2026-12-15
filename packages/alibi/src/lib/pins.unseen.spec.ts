import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Writable } from 'node:stream';
import { createVitest, type TestCase } from 'vitest/node';
import { alibi } from './plugin';
import { Store, storeDir } from './store';

const MODULES = resolve(import.meta.dirname, '../../../../node_modules');

type Files = Record<string, string>;
type Seen = { lines: string[]; states: Record<string, string> };

/**
 * A worker preload that gives node's fs binding a function the table does not know, before the wrap is
 * installed: `peekAll` reads a file through the binding's own `readFileUtf8`, taken before the wrap, so
 * no read of it can reach alibi.
 */
const PLANT = `
const b = process.binding('fs');
const raw = b.readFileUtf8;
Object.defineProperty(b, 'peekAll', {
  value: (path) => raw.call(b, path, 0),
  configurable: true,
  writable: true,
});
`;

const PEEK =
  "const peekAll = (p: string): string => (process as any).binding('fs').peekAll(p);\n";

function project(files: Files): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-unseen-')));
  mkdirSync(join(dir, 'node_modules'));
  for (const name of readdirSync(MODULES))
    if (!name.startsWith('.') || name === '.bin' || name === '.pnpm')
      symlinkSync(join(MODULES, name), join(dir, 'node_modules', name));
  writeFileSync(join(dir, 'package.json'), '{ "type": "module" }\n');
  writeFileSync(join(dir, 'plant.mjs'), PLANT);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

async function run(dir: string): Promise<Seen> {
  const lines: string[] = [];
  const out = new Writable({
    write(chunk: Buffer, _e, done) {
      lines.push(
        ...chunk
          .toString()
          .split('\n')
          .filter((l) => l !== ''),
      );
      done();
    },
  });
  const exitCode = process.exitCode;
  const v = await createVitest(
    'test',
    { root: dir, config: false, reporters: [], watch: false },
    {
      plugins: [alibi({}, 'pins-unseen')],
      cacheDir: join(dir, '.vite'),
      logLevel: 'silent',
      test: {
        name: 'p',
        include: ['**/*.spec.ts'],
        fsModuleCache: false,
        maxWorkers: 1,
        pool: 'forks',
        execArgv: ['--import', join(dir, 'plant.mjs')],
      },
    },
    { stdout: out, stderr: out },
  );
  try {
    const result = await v.runTestSpecifications(
      await v.globTestSpecifications(),
      true,
    );
    const states: Record<string, string> = {};
    for (const m of result.testModules)
      for (const t of m.children.allTests() as Iterable<TestCase>)
        states[t.name] = t.result().state;
    return { lines, states };
  } finally {
    await v.close();
    process.exitCode = exitCode;
  }
}

const counts = (s: Seen) => {
  const line = s.lines.find((l) => /^\d+ ran, \d+ cached/.test(l));
  const m = /^(\d+) ran, (\d+) cached/.exec(line ?? '');
  return m === null ? undefined : { ran: Number(m[1]), cached: Number(m[2]) };
};

const record = (dir: string, spec: string) =>
  new Store(storeDir(dir)).entry('p', spec)?.record;

describe('a call alibi cannot see into', () => {
  it('in a test: that test runs every time and the others come from the store; an edit of what it read shows', async () => {
    const dir = project({
      'data.txt': 'x',
      'a.spec.ts':
        "import { expect, it } from 'vitest';\n" +
        PEEK +
        "it('peeks', () => expect(peekAll(import.meta.dirname + '/data.txt')).toBe('x'));\n" +
        "it('plain', () => expect(1).toBe(1));\n",
    });
    const first = await run(dir);
    expect(first.states).toEqual({ peeks: 'passed', plain: 'passed' });
    const second = await run(dir);
    expect(counts(second)).toEqual({ ran: 1, cached: 1 });
    expect(record(dir, 'a.spec.ts')?.tests['peeks']?.unseen).toEqual([
      'peekAll',
    ]);
    writeFileSync(join(dir, 'data.txt'), 'y');
    const third = await run(dir);
    expect(third.states).toEqual({ peeks: 'failed', plain: 'passed' });
    expect(counts(third)).toEqual({ ran: 1, cached: 1 });
  });

  it('while the file loads: every test of the file runs every time; an edit of what it read shows', async () => {
    const dir = project({
      'data.txt': 'x',
      'b.spec.ts':
        "import { expect, it } from 'vitest';\n" +
        PEEK +
        "const v = peekAll(import.meta.dirname + '/data.txt');\n" +
        "it('uses', () => expect(v).toBe('x'));\n" +
        "it('plain', () => expect(1).toBe(1));\n",
      'c.spec.ts':
        "import { expect, it } from 'vitest';\nit('other', () => expect(2).toBe(2));\n",
    });
    await run(dir);
    const second = await run(dir);
    expect(counts(second)).toEqual({ ran: 2, cached: 1 });
    expect(record(dir, 'b.spec.ts')?.unseen).toEqual(['peekAll']);
    writeFileSync(join(dir, 'data.txt'), 'y');
    const third = await run(dir);
    expect(third.states).toEqual({
      uses: 'failed',
      plain: 'passed',
      other: 'passed',
    });
    expect(counts(third)).toEqual({ ran: 2, cached: 1 });
  });
});
