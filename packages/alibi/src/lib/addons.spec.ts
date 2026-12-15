import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Writable } from 'node:stream';
import type { Plugin } from 'vite';
import { createVitest, type TestCase } from 'vitest/node';
import type { Addon, Edges, Platform } from './addon';
import { alibi } from './plugin';
import { Store, storeDir } from './store';

const MODULES = resolve(import.meta.dirname, '../../../../node_modules');

const FILES: Record<string, string> = {
  'lib.ts': 'export const one = () => 1;\n',
  'a.spec.ts':
    "import { expect, it } from 'vitest';\nimport { one } from './lib';\nit('one', () => expect(one()).toBe(1));\n",
  'b.spec.ts':
    "import { expect, it } from 'vitest';\nit('two', () => expect(2).toBe(2));\n",
};

function project(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-addons-')));
  mkdirSync(join(dir, 'node_modules'));
  for (const name of readdirSync(MODULES))
    if (!name.startsWith('.') || name === '.bin' || name === '.pnpm')
      symlinkSync(join(MODULES, name), join(dir, 'node_modules', name));
  writeFileSync(join(dir, 'package.json'), '{ "type": "module" }\n');
  for (const [path, text] of Object.entries(FILES))
    writeFileSync(join(dir, path), text);
  return dir;
}

/** A platform that answers for the projects of one name, and fails the case when it is opened. */
const answering = (name: string): Platform => ({
  claims: (p) => p.name === name,
  ownProcess: false,
  firstInstanceOwns: false,
  open: () => {
    throw new Error('opened');
  },
});

/** Names `data.txt` from the module that defines `one`, hashed by its text. */
const dataFile: Edges = {
  id: 'data file 1',
  names: (parsed) =>
    parsed.text.includes('export const one')
      ? { names: ['data.txt'], unreadable: false }
      : undefined,
  file: (root, _from, name) => ({
    path: name,
    hash: existsSync(join(root, name))
      ? readFileSync(join(root, name), 'utf8')
      : 'absent',
    opaque: false,
  }),
};

/** One run of the project `p` in `dir`: the lines the tool printed, and each test's state. */
async function run(
  dir: string,
  addons: readonly Addon[],
  others: readonly Plugin[] = [],
) {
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
      plugins: [...others, alibi({ addons })],
      cacheDir: join(dir, '.vite'),
      logLevel: 'silent',
      test: {
        name: 'p',
        include: ['**/*.spec.ts'],
        fsModuleCache: false,
        maxWorkers: 1,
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
    return {
      lines: lines.map((l) => l.replaceAll(dir, '<dir>')),
      states,
    };
  } finally {
    await v.close();
    process.exitCode = exitCode;
  }
}

describe('the add-ons a project lists', { timeout: 60_000 }, () => {
  it('steps aside, naming both in order of name, when two answer for one project, and records nothing', async () => {
    const dir = project();
    const both = [
      { name: 'zeta', platform: answering('p') },
      { name: 'alpha', platform: answering('p') },
    ];
    const got = await run(dir, both);
    expect(got.lines).toContain(
      'alibi steps aside for project "p" (addons "alpha" and "zeta" are both tied to it): its tests all run and nothing of it is kept.',
    );
    expect(got.states).toEqual({ one: 'passed', two: 'passed' });
    const again = await run(dir, both);
    expect(again).toEqual(got);
    expect(existsSync(storeDir(dir))).toBe(false);
  });

  it('steps aside when one add-on answers for the project and another names extra files, and records nothing', async () => {
    const hooked: Addon = { name: 'beta', edges: dataFile };
    const dir = project();
    writeFileSync(join(dir, 'data.txt'), '1');
    const listed = [hooked, { name: 'alpha', platform: answering('p') }];
    const got = await run(dir, listed);
    expect(got.lines).toContain(
      `alibi steps aside for project "p" (addon "alpha" is tied to it and can't see files included by "beta"): its tests all run and nothing of it is kept.`,
    );
    expect(got.states).toEqual({ one: 'passed', two: 'passed' });
    expect(await run(dir, listed)).toEqual(got);
    expect(existsSync(storeDir(dir))).toBe(false);
    const plain = project();
    writeFileSync(join(plain, 'data.txt'), '1');
    const idle = [hooked, { name: 'alpha', platform: answering('other') }];
    expect((await run(plain, idle)).states).toEqual({
      one: 'passed',
      two: 'passed',
    });
    expect((await run(plain, idle)).lines).toEqual([
      '0 ran, 2 cached (nothing they depend on changed)',
    ]);
    writeFileSync(join(plain, 'data.txt'), '2');
    const changed = await run(plain, idle);
    expect(changed.lines).toEqual([
      '1 ran, 1 cached (nothing they depend on changed)',
    ]);
  });

  it('an addon a plain project lists for its edges alone is part of the key, so its own files move it; one with neither a platform that answers nor edges is not', async () => {
    const dir = project();
    writeFileSync(join(dir, 'data.txt'), '1');
    const tool = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-addon-tool-')));
    writeFileSync(join(tool, 'addon.js'), 'export const reads = 1;\n');
    const listed: Addon[] = [
      {
        name: 'beta',
        edges: dataFile,
        tool: { dir: tool, entries: ['addon'] },
      },
      {
        name: 'idle',
        platform: answering('other'),
        tool: { dir: tool, entries: ['addon'] },
      },
      { name: 'bare', tool: { dir: tool, entries: ['addon'] } },
    ];
    const once = await run(dir, listed);
    expect(once.states).toEqual({ one: 'passed', two: 'passed' });
    expect((await run(dir, listed)).lines).toEqual([
      '0 ran, 2 cached (nothing they depend on changed)',
    ]);
    const parts = () =>
      new Store(storeDir(dir))
        .envs('p')!
        .current.parts.filter(([n]) => n.startsWith('addon '));
    const before = parts();
    expect(before.map(([n]) => n)).toEqual(['addon beta']);
    writeFileSync(join(tool, 'addon.js'), 'export const reads = 2;\n');
    const moved = await run(dir, listed);
    expect(moved.states).toEqual({ one: 'passed', two: 'passed' });
    expect(moved.lines).toEqual(once.lines);
    expect(parts().map(([n]) => n)).toEqual(['addon beta']);
    expect(parts()).not.toEqual(before);
  });

  it('changes nothing when a listed add-on answers for no project', async () => {
    const without = project();
    const listed = project();
    const idle = [{ name: 'idle', platform: answering('other') }];
    const first = [await run(without, []), await run(without, [])];
    const second = [await run(listed, idle), await run(listed, idle)];
    expect(second).toEqual(first);
    expect(first[1]!.lines).toEqual([
      '0 ran, 2 cached (nothing they depend on changed)',
    ]);
  });

  it('steps aside when the tests reach vitest as other code than their files, and records nothing', async () => {
    const built = project();
    const building: Plugin = {
      name: 'building',
      enforce: 'pre',
      load: (id) =>
        id.endsWith('.spec.ts')
          ? `${readFileSync(id, 'utf8')}\n// built\n`
          : undefined,
    };
    const got = await run(built, [], [building]);
    expect(got.lines).toContain(
      'alibi steps aside for project "p" (its tests are built before vitest runs them, and no addon handles that): its tests all run and nothing of it is kept.',
    );
    expect(got.states).toEqual({ one: 'passed', two: 'passed' });
    expect(await run(built, [], [building])).toEqual(got);
    expect(existsSync(storeDir(built))).toBe(false);
    const plain = project();
    const once = await run(plain, []);
    expect(once.states).toEqual({ one: 'passed', two: 'passed' });
    expect((await run(plain, [])).lines).toEqual([
      '0 ran, 2 cached (nothing they depend on changed)',
    ]);
  });

  it('fails the run, naming the addon, when its edges hook throws on a file; nothing is kept', async () => {
    const dir = project();
    const boom: Addon = {
      name: 'boom',
      edges: {
        ...dataFile,
        names: () => {
          throw new Error('names broke');
        },
      },
    };
    await expect(run(dir, [boom])).rejects.toMatchObject({
      message: 'alibi: addon "boom" failed: names broke',
    });
    expect(existsSync(storeDir(dir))).toBe(false);
  });

  it('fails the run, naming the addon, when its platform throws while asked to claim a project; nothing is kept', async () => {
    const dir = project();
    const bang: Addon = {
      name: 'bang',
      platform: {
        ...answering('p'),
        claims: () => {
          throw new Error('claims broke');
        },
      },
    };
    await expect(run(dir, [bang])).rejects.toMatchObject({
      message: 'alibi: addon "bang" failed: claims broke',
    });
    expect(existsSync(storeDir(dir))).toBe(false);
  });
});
