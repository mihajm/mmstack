import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Writable } from 'node:stream';
import type { Plugin } from 'vite';
import { describe, expect, it } from 'vitest';
import { createVitest } from 'vitest/node';
import type { InlineConfig, JsonTestResults, Vitest } from 'vitest/node';
import { alibi, type Options } from './plugin';
import { Session, WORDS } from './run';
import { Store, storeDir } from './store';

const MODULES = resolve(import.meta.dirname, '../../../../node_modules');

type Files = Record<string, string>;

function write(dir: string, files: Files) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

/** The run log and the execution counter of a project, beside it: the tool does not watch them. */
const side = new Map<string, { loads: string; count: string }>();

function project(files: Files): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-failures-')));
  mkdirSync(join(dir, 'node_modules'));
  for (const name of readdirSync(MODULES))
    if (!name.startsWith('.') || name === '.bin' || name === '.pnpm')
      symlinkSync(join(MODULES, name), join(dir, 'node_modules', name));
  write(dir, { 'package.json': '{ "type": "module" }\n', ...files });
  side.set(dir, { loads: `${dir}.loads.txt`, count: `${dir}.count.txt` });
  writeFileSync(`${dir}.count.txt`, '0');
  return dir;
}

const edit = (dir: string, path: string, from: string, to: string) => {
  const text = readFileSync(join(dir, path), 'utf8');
  if (!text.includes(from)) throw new Error(`${path} holds no ${from}`);
  writeFileSync(join(dir, path), text.replace(from, to));
};

const HEAD = [
  "import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';",
  "import { afterEach, beforeAll, describe, expect, it } from 'vitest';",
  "const log = (s: string) => appendFileSync(process.env['LOADS']!, `${s}\\n`);",
  'const count = () => {',
  "  const n = Number(readFileSync(process.env['COUNT']!, 'utf8')) + 1;",
  "  writeFileSync(process.env['COUNT']!, String(n));",
  '  return n;',
  '};',
].join('\n');

const spec = (name: string, body: string, head = '') =>
  `${HEAD}\n${head}\nlog('load ${name}');\nvoid count;\nvoid afterEach;\nvoid beforeAll;\nvoid describe;\n${body}\n`;

const t = (name: string, check = 'expect(1).toBe(1);') =>
  `it('${name}', () => { log('ran ${name}'); ${check} });`;

type Go = {
  options?: Options;
  test?: InlineConfig;
  before?: Plugin[];
  plugin?: boolean;
};

type Out = {
  code: number | string | undefined;
  out: string;
  /** Every test run, in either instance, as often as it ran. */
  ran: string[];
  loads: number;
  tests: Record<string, string>;
  cached: string[];
  session: Session;
  vitest: Vitest;
};

async function go(dir: string, o: Go = {}): Promise<Out> {
  let out = '';
  const sink = new Writable({
    write(chunk, _e, done) {
      out += String(chunk);
      done();
    },
  });
  const json = join(dir, '.r.json');
  const { loads, count } = side.get(dir)!;
  writeFileSync(loads, '');
  rmSync(json, { force: true });
  const exitCode = process.exitCode;
  process.exitCode = undefined;
  const v = await createVitest(
    {
      root: dir,
      config: false,
      watch: false,
      reporters: ['json'],
      outputFile: { json },
    },
    {
      plugins: [
        ...(o.before ?? []),
        ...(o.plugin === false ? [] : [alibi(o.options)]),
      ],
      cacheDir: join(dir, '.vite'),
      logLevel: 'silent',
      test: {
        include: ['**/*.spec.ts'],
        fsModuleCache: false,
        maxWorkers: 2,
        env: { LOADS: loads, COUNT: count },
        ...o.test,
      },
    },
    { stdout: sink, stderr: sink },
  );
  let code: Out['code'];
  try {
    await v.start([]);
  } finally {
    await v.close();
    code = process.exitCode ?? 0;
    process.exitCode = exitCode;
  }
  const log = readFileSync(loads, 'utf8').split('\n').filter(Boolean);
  const tests: Record<string, string> = {};
  const cached: string[] = [];
  if (existsSync(json)) {
    const r = JSON.parse(readFileSync(json, 'utf8')) as JsonTestResults;
    for (const f of r.testResults)
      for (const a of f.assertionResults) {
        const name = `${f.name.slice(dir.length + 1)} > ${a.fullName}`;
        tests[name] =
          `${a.status} ${(a.failureMessages ?? []).map((m) => m.split('\n')[0]).join(' | ')}`.trim();
        const meta = a.meta as { alibi?: { cached?: boolean } } | undefined;
        if (meta?.alibi?.cached === true) cached.push(name);
      }
  }
  return {
    code,
    out,
    ran: log
      .filter((l) => l.startsWith('ran '))
      .map((l) => l.slice(4))
      .sort(),
    loads: log.filter((l) => l.startsWith('load ')).length,
    tests,
    cached: cached.sort(),
    session: Session.of(v),
    vitest: v,
  };
}

const entry = (dir: string, file: string) =>
  new Store(storeDir(dir)).entry('', file);

const passes = (o: Out) =>
  o.session.confirmed.map((c) => ({
    key: c.key,
    tests: c.tests,
    repeated: c.repeated,
    flipped: c.flipped,
    held: c.held,
    ran: c.ran,
  }));

const flakyLine = (test: string) => WORDS.flaky(test);

describe('a fresh failure runs once more, with its group, in the second instance', () => {
  const held = () =>
    project({
      'lib.ts': 'export const want = 2;\n',
      'h.spec.ts': spec(
        'h',
        `${t('h pass')}\n${t('h fail', 'expect(want).toBe(3);')}`,
        "import { want } from './lib';",
      ),
    });

  it('a failure that holds: reported from the store with its message, the run fails; an edit of what it reads runs it', async () => {
    const dir = held();
    const first = await go(dir);
    expect(first.code).toBe(1);
    expect(first.ran).toEqual(['h fail', 'h fail', 'h pass']);
    expect(passes(first)).toEqual([
      {
        key: 'h.spec.ts',
        tests: ['h fail'],
        repeated: ['h fail'],
        flipped: [],
        held: false,
        ran: true,
      },
    ]);
    expect(entry(dir, 'h.spec.ts')?.record.tests['h fail']?.result).toEqual({
      state: 'fail',
      errors: [
        {
          name: 'AssertionError',
          message: 'expected 2 to be 3 // Object.is equality',
        },
      ],
    });
    const again = await go(dir);
    expect(again.code).toBe(1);
    expect(again.ran).toEqual([]);
    expect(again.loads).toBe(0);
    expect(again.tests).toEqual(first.tests);
    expect(again.cached).toEqual(['h.spec.ts > h fail', 'h.spec.ts > h pass']);
    expect(again.out).toContain(
      '0 ran, 1 cached (nothing they depend on changed), 1 failed (cached)',
    );
    edit(dir, 'lib.ts', 'want = 2', 'want = 3');
    const edited = await go(dir);
    expect(edited.code).toBe(0);
    expect(edited.ran).toEqual(['h fail']);
  });

  it('cacheFailures off: the failure runs every time and no second instance is made', async () => {
    const dir = held();
    await go(dir);
    const off = { options: { cacheFailures: false } };
    const first = await go(dir, off);
    expect(first.ran).toEqual(['h fail']);
    expect(first.loads).toBe(1);
    expect(passes(first)).toEqual([]);
    const second = await go(dir, off);
    expect(second.code).toBe(1);
    expect(second.ran).toEqual(['h fail']);
    expect(second.loads).toBe(1);
    expect(passes(second)).toEqual([]);
    expect(second.out).not.toContain('cacheFailures');
  });

  it('a failure that reads what another test wrote: the pass runs it with its group, and it repeats', async () => {
    const dir = project({
      'g.spec.ts': spec(
        'g',
        [
          'let shared = 0;',
          "it('g write', () => { log('ran g write'); shared = 42; });",
          "it('g read', () => { log('ran g read'); expect(shared).toBe(99); });",
          t('g other'),
        ].join('\n'),
      ),
    });
    const first = await go(dir);
    expect(first.tests['g.spec.ts > g read']).toBe(
      'failed AssertionError: expected 42 to be 99 // Object.is equality',
    );
    expect(passes(first)).toEqual([
      {
        key: 'g.spec.ts',
        tests: ['g write', 'g read'],
        repeated: ['g read'],
        flipped: [],
        held: false,
        ran: true,
      },
    ]);
    expect(first.ran).toEqual([
      'g other',
      'g read',
      'g read',
      'g write',
      'g write',
    ]);
    const alone = await go(dir, {
      plugin: false,
      test: { testNamePattern: 'g read' },
    });
    expect(alone.tests['g.spec.ts > g read']).toBe(
      'failed AssertionError: expected +0 to be 99 // Object.is equality',
    );
    const again = await go(dir);
    expect(again.ran).toEqual([]);
    expect(again.code).toBe(1);
    expect(again.tests['g.spec.ts > g read']).toBe(
      first.tests['g.spec.ts > g read'],
    );
  });
});

describe('a flip', () => {
  const flipping = () =>
    project({
      'f.spec.ts': spec(
        'f',
        `${t('f flip', 'expect(count() % 2).toBe(0);')}\n${t('f other')}`,
      ),
    });

  it('a test that fails every second time it runs: flaky, never reported from the store, its file pinned, the line once', async () => {
    const dir = flipping();
    const line = flakyLine('f.spec.ts > f flip');
    const first = await go(dir);
    expect(first.code).toBe(1);
    expect(passes(first).map((p) => p.flipped)).toEqual([['f flip']]);
    expect(first.out.split(line).length - 1).toBe(1);
    const rec = entry(dir, 'f.spec.ts')?.record;
    expect(rec?.flaky).toEqual(['f flip']);
    expect(rec?.pinned).toBe(true);
    expect(rec?.wholeFile).toBe(true);
    expect(rec?.tests['f flip']?.result).toBeUndefined();
    for (let i = 0; i < 2; i++) {
      const next = await go(dir);
      expect(next.code).toBe(1);
      expect(next.ran).toEqual(['f flip', 'f flip', 'f other', 'f other']);
      expect(passes(next).map((p) => p.tests)).toEqual([['f flip', 'f other']]);
      expect(next.cached).toEqual([]);
      expect(next.out).not.toContain(line);
    }
  });

  it('a flip in a file reported live: nothing runs again, the line is said, the entry is pinned', async () => {
    const dir = flipping();
    const first = await go(dir);
    expect(first.ran).toEqual(['f flip', 'f flip', 'f other']);
    expect(first.session.replaced).toEqual([]);
    expect(passes(first)[0]?.held).toBe(false);
    expect(first.tests['f.spec.ts > f flip']).toMatch(/^failed /);
    expect(first.out).toContain(flakyLine('f.spec.ts > f flip'));
    expect(entry(dir, 'f.spec.ts')?.record.pinned).toBe(true);
  });

  it('a flip in a file whose report is held: the file runs in full in the same invocation, and that run is reported', async () => {
    const dir = project({
      'lib.ts': 'export const k = 1;\n',
      'p.spec.ts': spec(
        'p',
        `${t('p flip', 'void k; expect(count() % 2).toBe(1);')}\n${t('p other')}`,
        "import { k } from './lib';",
      ),
    });
    const first = await go(dir);
    expect(first.code).toBe(0);
    edit(dir, 'lib.ts', 'k = 1', 'k = 2');
    const held = await go(dir);
    expect(passes(held)).toEqual([
      {
        key: 'p.spec.ts',
        tests: ['p flip'],
        repeated: [],
        flipped: ['p flip'],
        held: true,
        ran: true,
      },
      {
        key: 'p.spec.ts',
        tests: ['p flip', 'p other'],
        repeated: [],
        flipped: ['p flip'],
        held: true,
        ran: true,
      },
    ]);
    expect(held.session.replaced.map((r) => r.guard)).toEqual(['whole file']);
    expect(held.ran).toEqual([
      'p flip',
      'p flip',
      'p flip',
      'p flip',
      'p other',
      'p other',
    ]);
    expect(held.cached).toEqual([]);
    expect(held.tests['p.spec.ts > p flip']).toMatch(/^failed /);
    expect(held.code).toBe(1);
    expect(held.out).toContain(flakyLine('p.spec.ts > p flip'));
    const rec = entry(dir, 'p.spec.ts')?.record;
    expect(rec?.flaky).toEqual(['p flip']);
    expect(rec?.pinned).toBe(true);
  });
});

describe('never confirmed, never reused', () => {
  it('a timeout, an error that is not an assertion, a failure in a hook', async () => {
    const dir = project({
      'x.spec.ts': spec(
        'x',
        [
          "it('x slow', async () => { log('ran x slow'); await new Promise((r) => setTimeout(r, 300)); }, 20);",
          t('x throws', "throw new TypeError('not an assertion');"),
          "describe('X', () => { afterEach(() => { throw new Error('after each'); }); " +
            t('x hooked') +
            ' });',
          t('x pass'),
        ].join('\n'),
      ),
      'y.spec.ts': spec(
        'y',
        `beforeAll(() => { expect(1).toBe(2); });\n${t('y one')}`,
      ),
    });
    for (let i = 0; i < 2; i++) {
      const r = await go(dir);
      expect(r.code).toBe(1);
      expect(passes(r)).toEqual([]);
      expect(r.ran).toEqual(
        i === 0
          ? ['x hooked', 'x pass', 'x slow', 'x throws']
          : ['x hooked', 'x slow', 'x throws'],
      );
      expect(r.cached).toEqual(i === 0 ? [] : ['x.spec.ts > x pass']);
    }
  });

  it('a test that skips itself is reused as a skip; a run cut short writes nothing for its file', async () => {
    const dir = project({
      's.spec.ts': spec(
        's',
        `it('s skips', (ctx) => { log('ran s skips'); ctx.skip('not today'); });\n${t('s pass')}`,
      ),
    });
    const first = await go(dir);
    expect(first.tests['s.spec.ts > s skips']).toBe('skipped');
    expect(entry(dir, 's.spec.ts')).toBeDefined();
    const again = await go(dir);
    expect(again.ran).toEqual([]);
    expect(again.tests).toEqual(first.tests);
    const cut = project({
      'c.spec.ts': spec(
        'c',
        `${t('c first')}\nit('c slow', async () => { log('ran c slow'); await new Promise((r) => setTimeout(r, 1500)); });`,
      ),
    });
    const canceller: Plugin = {
      name: 'canceller',
      enforce: 'pre',
      configureVitest({ vitest }) {
        vitest.config.reporters.push({
          onTestCaseResult(test) {
            if (test.name === 'c first')
              void vitest.cancelCurrentRun('keyboard-input');
          },
        });
      },
    };
    await go(cut, { before: [canceller] });
    expect(entry(cut, 'c.spec.ts')).toBeUndefined();
  });

  it('an error raised outside every test during the pass: nothing is confirmed', async () => {
    const dir = project({
      'e.spec.ts': spec(
        'e',
        [
          t(
            'e fail',
            "if (count() === 2) setTimeout(() => { throw new Error('late in the pass'); }, 0); expect(1).toBe(2);",
          ),
          t('e pass'),
        ].join('\n'),
      ),
    });
    const first = await go(dir);
    expect(passes(first)).toEqual([
      {
        key: 'e.spec.ts',
        tests: ['e fail'],
        repeated: [],
        flipped: ['e fail'],
        held: false,
        ran: true,
      },
    ]);
    expect(
      entry(dir, 'e.spec.ts')?.record.tests['e fail']?.result,
    ).toBeUndefined();
    const again = await go(dir);
    expect(again.ran).toContain('e fail');
  });
});
