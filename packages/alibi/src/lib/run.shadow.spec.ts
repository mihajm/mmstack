import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createVitest } from 'vitest/node';
import { alibi, type Options } from './plugin';
import { Session, WORDS } from './run';
import type { Shadow } from './settings';
import { durationOf } from './shadow';
import { Store, storeDir } from './store';

const MODULES = resolve(import.meta.dirname, '../../../../node_modules');

type Files = Record<string, string>;

function project(files: Files): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-shadow-')));
  mkdirSync(join(dir, 'node_modules'));
  for (const name of readdirSync(MODULES))
    if (!name.startsWith('.') || name === '.bin' || name === '.pnpm')
      symlinkSync(join(MODULES, name), join(dir, 'node_modules', name));
  writeFileSync(`${dir}.loads.txt`, '');
  writeFileSync(`${dir}.flag.txt`, '');
  const all = { 'package.json': '{ "type": "module" }\n', ...files };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

const edit = (dir: string, path: string, from: string, to: string) => {
  const text = readFileSync(join(dir, path), 'utf8');
  if (!text.includes(from)) throw new Error(`${path} holds no ${from}`);
  writeFileSync(join(dir, path), text.replace(from, to));
};

const HEAD = [
  "import { appendFileSync, readFileSync } from 'node:fs';",
  "import { expect, it } from 'vitest';",
  "const log = (s: string) => appendFileSync(process.env['LOADS']!, `${s}\\n`);",
  "const flag = () => readFileSync(process.env['FLAG']!, 'utf8') === '1';",
  'const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));',
  'void flag;',
  'void sleep;',
].join('\n');

const spec = (name: string, body: string, head = '') =>
  `${HEAD}\n${head}\nlog('load ${name}');\n${body}\n`;

const t = (name: string, check = 'expect(1).toBe(1);') =>
  `it('${name}', async () => { log('ran ${name}'); ${check} });`;

type Out = {
  code: number | string | undefined;
  out: string;
  ran: string[];
  loads: number;
  session: Session;
};

async function go(dir: string, shadow?: Shadow): Promise<Out> {
  let out = '';
  const sink = new Writable({
    write(chunk, _e, done) {
      out += String(chunk);
      done();
    },
  });
  const loads = `${dir}.loads.txt`;
  writeFileSync(loads, '');
  const exitCode = process.exitCode;
  process.exitCode = undefined;
  const options: Options = shadow === undefined ? {} : { shadow };
  const v = await createVitest(
    { root: dir, config: false, watch: false, reporters: [] },
    {
      plugins: [alibi(options)],
      cacheDir: join(dir, '.vite'),
      logLevel: 'silent',
      test: {
        include: ['**/*.spec.ts'],
        fsModuleCache: false,
        maxWorkers: 2,
        env: { LOADS: loads, FLAG: `${dir}.flag.txt` },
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
  return {
    code,
    out,
    ran: log
      .filter((l) => l.startsWith('ran '))
      .map((l) => l.slice(4))
      .sort(),
    loads: log.filter((l) => l.startsWith('load ')).length,
    session: Session.of(v),
  };
}

const entry = (dir: string, file: string) =>
  new Store(storeDir(dir)).entry('', file);

const passes = (o: Out) =>
  o.session.shadowed.flatMap((s) =>
    s.passes.map((p) => ({
      key: p.key,
      whole: p.whole,
      tests: p.tests,
      mismatches: p.mismatches,
    })),
  );

const said = (o: Out) =>
  o.out.split('\n').filter((l) => l.startsWith('alibi: '));

describe(
  'shadow mode: results reported from the store run again and are compared',
  { timeout: 120_000 },
  () => {
    it("'off', the default: a run that reports everything from the store makes no second instance", async () => {
      const dir = project({
        'a.spec.ts': spec('a', `${t('a one')}\n${t('a two')}`),
      });
      await go(dir);
      for (const shadow of [undefined, 'off'] as const) {
        const o = await go(dir, shadow);
        expect(o.code).toBe(0);
        expect(o.loads).toBe(0);
        expect(o.session.shadowed).toEqual([]);
        expect(said(o)).toEqual([]);
      }
    });

    it("'all': a stored pass that depends on another test through a method call is found; the run fails, the file is pinned and runs whole next time", async () => {
      const dir = project({
        'lib.ts': [
          'const reg = new Map<string, number>();',
          'function step() { return 1; }',
          "export function add() { reg.set('n', (reg.get('n') ?? 0) + step()); }",
          "export function seen() { return reg.get('n'); }",
          '',
        ].join('\n'),
        'a.spec.ts': spec(
          'a',
          `${t('a adds', 'add();')}\n${t('b reads', 'expect(seen()).toBe(1);')}`,
          "import { add, seen } from './lib';",
        ),
      });
      expect((await go(dir, 'all')).code).toBe(0);
      edit(dir, 'lib.ts', 'return 1;', 'return 2;');
      const o = await go(dir, 'all');
      expect(passes(o)).toEqual([
        {
          key: 'a.spec.ts',
          whole: true,
          tests: ['a adds', 'b reads'],
          mismatches: ['b reads'],
        },
      ]);
      expect(said(o)).toContain(WORDS.mismatch('a.spec.ts > b reads'));
      expect(o.code).toBe(1);
      const rec = entry(dir, 'a.spec.ts')!.record;
      expect(rec.flaky).toEqual(['b reads']);
      expect(rec.pinned).toBe(true);
      expect(rec.tests['b reads']?.result).toBeUndefined();
      const next = await go(dir);
      expect(next.ran).toContain('a adds');
      expect(next.ran).toContain('b reads');
    });

    it('a match moves verified to this run and changes nothing else in the record', async () => {
      const dir = project({
        'a.spec.ts': spec('a', `${t('a one')}\n${t('a two')}`),
      });
      await go(dir);
      const before = entry(dir, 'a.spec.ts')!;
      const o = await go(dir, 'all');
      expect(o.code).toBe(0);
      expect(passes(o)).toEqual([
        {
          key: 'a.spec.ts',
          whole: true,
          tests: ['a one', 'a two'],
          mismatches: [],
        },
      ]);
      const after = entry(dir, 'a.spec.ts')!;
      const now = new Store(storeDir(dir)).runs();
      expect(now).toBeGreaterThan(before.record.verified['a one']!);
      expect(after.record).toEqual({
        ...before.record,
        verified: { 'a one': now, 'a two': now },
      });
      expect(after.tree).toEqual(before.tree);
      expect(said(o)).toEqual([WORDS.verified(0)]);
    });

    it('with a small share only the least recently verified test runs, and over runs every stored result gets its turn', async () => {
      const dir = project({
        'a.spec.ts': spec(
          'a',
          ['a1', 'a2', 'a3'].map((n) => t(n, 'await sleep(600);')).join('\n'),
        ),
      });
      await go(dir);
      const share = { share: 0.5 };
      const turns: string[][] = [];
      for (let run = 0; run < 3; run++) {
        const o = await go(dir, share);
        expect(o.code).toBe(0);
        const p = passes(o);
        expect(p).toHaveLength(1);
        expect(p[0]).toMatchObject({ whole: false, mismatches: [] });
        turns.push(p[0]!.tests);
        const s = o.session.shadowed[0]!;
        expect(s.spentMs).toBeLessThan(s.savedMs);
      }
      expect(turns).toEqual([['a1'], ['a2'], ['a3']]);
    });

    it('a small share on a fully cached project of fast tests still re-runs something: a file kept out of the run saves its load too', async () => {
      const files: Files = {};
      for (let i = 0; i < 20; i++) {
        const n = String(i).padStart(2, '0');
        files[`f${n}.spec.ts`] = spec(
          `f${n}`,
          `${t(`f${n} a`)}\n${t(`f${n} b`)}`,
        );
      }
      const dir = project(files);
      expect((await go(dir)).code).toBe(0);
      const o = await go(dir, { share: 0.1 });
      expect(o.code).toBe(0);
      const p = passes(o);
      expect(p.length).toBeGreaterThan(0);
      for (const pass of p) expect(pass.mismatches).toEqual([]);
      const s = o.session.shadowed[0]!;
      let durations = 0;
      for (const key of Object.keys(files)) {
        const e = entry(dir, key)!;
        for (const id of e.record.order) durations += durationOf(e, id);
      }
      expect(s.savedMs).toBeGreaterThan(durations);
    });

    it('a test run again without its group would fail; it runs with it, and its result holds', async () => {
      const dir = project({
        'g.spec.ts': spec(
          'g',
          [
            'let shared = 0;',
            t('g write', 'shared = 42;'),
            t('g read', 'expect(shared).toBe(42);'),
            t('g slow one', 'await sleep(600);'),
            t('g slow two', 'await sleep(600);'),
          ].join('\n'),
        ),
      });
      await go(dir);
      const store = new Store(storeDir(dir));
      const e = store.entry('', 'g.spec.ts')!;
      expect(e.record.groups).toEqual([['g write', 'g read']]);
      store.writeEntry('', 'g.spec.ts', {
        ...e,
        record: {
          ...e.record,
          verified: {
            ...e.record.verified,
            'g read': 0,
            'g slow one': 0,
            'g slow two': 0,
          },
        },
      });
      const o = await go(dir, { share: 0.5 });
      expect(passes(o)).toEqual([
        {
          key: 'g.spec.ts',
          whole: false,
          tests: ['g write', 'g read'],
          mismatches: [],
        },
      ]);
      expect(o.code).toBe(0);
    });

    const leaning = () =>
      project({
        'a.spec.ts': spec(
          'a',
          `${t('w', 'await sleep(600); list.push(1);')}\n${t('r', 'expect(list).toEqual([1]);')}`,
          'const list: number[] = [];',
        ),
        'z.spec.ts': spec('z', t('z', 'await sleep(2000);')),
      });
    const rerunOf = (o: Out) =>
      o.session.shadowed.flatMap((s) => s.passes).find((p) => p.rerun)?.rerun;

    it('with a share, a stored pass that mismatches only without the rest of its file: the whole file runs once more and gives it, so the file is pinned, nothing is flaky, the run does not fail', async () => {
      const dir = leaning();
      expect((await go(dir)).code).toBe(0);
      edit(dir, 'a.spec.ts', 'list.push(1);', 'list.push(1); void 0;');
      const o = await go(dir, { share: 0.2 });
      expect(passes(o)).toEqual([
        { key: 'a.spec.ts', whole: false, tests: ['r'], mismatches: [] },
      ]);
      expect(rerunOf(o)).toMatchObject({ ran: true, depends: ['r'] });
      expect(said(o)).toContain(WORDS.depends('a.spec.ts > r'));
      expect(said(o)).not.toContain(WORDS.mismatch('a.spec.ts > r'));
      expect(o.code).toBe(0);
      const rec = entry(dir, 'a.spec.ts')!.record;
      expect([rec.flaky, rec.pinned, rec.wholeFile]).toEqual([[], true, true]);
      expect(rec.tests['r']?.result?.state).toBe('pass');
      const next = await go(dir, { share: 0.2 });
      expect(next.code).toBe(0);
      expect(next.ran).toEqual([]);
      expect(passes(next)).toEqual([]);
      expect(said(next).filter((l) => l.includes('a.spec.ts > r'))).toEqual([]);
      edit(dir, 'a.spec.ts', 'void 0;', 'void 1;');
      const edited = await go(dir, { share: 0.2 });
      expect(edited.code).toBe(0);
      expect(edited.ran).toEqual(['r', 'w']);
    });

    it('with a share, a stale stored pass found by a pass of a part: the whole file gives another result too, so the test is flaky and the run fails; the next run runs it', async () => {
      const dir = leaning();
      expect((await go(dir)).code).toBe(0);
      edit(dir, 'a.spec.ts', 'list.push(1);', 'list.push(2);');
      const o = await go(dir, { share: 0.2 });
      expect(passes(o)).toEqual([
        { key: 'a.spec.ts', whole: false, tests: ['r'], mismatches: ['r'] },
      ]);
      expect(rerunOf(o)).toMatchObject({ ran: true, depends: [] });
      expect(said(o)).toContain(WORDS.mismatch('a.spec.ts > r'));
      expect(said(o)).not.toContain(WORDS.depends('a.spec.ts > r'));
      expect(o.code).toBe(1);
      const rec = entry(dir, 'a.spec.ts')!.record;
      expect([rec.flaky, rec.pinned, rec.wholeFile]).toEqual([
        ['r'],
        true,
        true,
      ]);
      const next = await go(dir, { share: 0.2 });
      expect(new Set(next.ran)).toEqual(new Set(['r', 'w']));
      expect(next.code).toBe(1);
    });

    it('an error raised outside every test during the pass: nothing is marked verified', async () => {
      const dir = project({
        'u.spec.ts': spec(
          'u',
          `${t('u one')}\n${t('u late', "if (flag()) setTimeout(() => { throw new Error('late boom'); }, 0);")}`,
        ),
      });
      await go(dir);
      const before = entry(dir, 'u.spec.ts')!.record.verified;
      writeFileSync(`${dir}.flag.txt`, '1');
      const o = await go(dir, 'all');
      const after = entry(dir, 'u.spec.ts')!.record;
      expect(after.verified).toEqual(before);
      expect(passes(o)[0]?.mismatches).toEqual(['u one', 'u late']);
      expect(o.code).toBe(1);
    });
  },
);
