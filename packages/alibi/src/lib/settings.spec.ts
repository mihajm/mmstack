import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRunnableDevEnvironment, resolveConfig } from 'vite';
import {
  CONFIG_NAMES,
  DEFAULTS,
  combine,
  globTest,
  loadSettings,
  parseSettings,
  settingsFiles,
  type Settings,
} from './settings';

const SCRATCH = '/tmp/alibi-t3c-m4a/fixtures';
const VITE = { resolveConfig, createRunnableDevEnvironment };

function fixture(name: string, files: Record<string, string>): string {
  const dir = join(SCRATCH, name);
  mkdirSync(join(dir, 'node_modules'), { recursive: true });
  for (const [path, text] of Object.entries(files))
    writeFileSync(join(dir, path), text);
  return realpathSync(dir);
}

const problem = (value: unknown, ignore: string[] = []) => {
  try {
    parseSettings(value, 'alibi.config.ts', ignore);
  } catch (e) {
    return (e as Error).message;
  }
  return undefined;
};

describe('parseSettings', () => {
  it('keeps every setting of the right type as it is given', () => {
    const typecheck = () => 'ok';
    const build = { run: () => 'built', always: true };
    const all: Settings = {
      cacheFailures: false,
      wholeFile: ['**/*.flow.spec.ts'],
      alwaysRun: ['e2e/**'],
      shadow: { share: 0.1 },
      before: { typecheck },
      after: { build },
      testOutput: true,
    };
    expect(parseSettings(all, 'f')).toEqual(all);
    expect(parseSettings(all, 'f').before?.['typecheck']).toBe(typecheck);
    expect(parseSettings({ shadow: 'all' }, 'f')).toEqual({ shadow: 'all' });
    expect(parseSettings({ shadow: 'off' }, 'f')).toEqual({ shadow: 'off' });
    expect(parseSettings({ shadow: { share: 0 } }, 'f')).toEqual({
      shadow: { share: 0 },
    });
    expect(parseSettings({ shadow: { share: 1 } }, 'f')).toEqual({
      shadow: { share: 1 },
    });
    expect(
      parseSettings({ before: { a: { run: () => 1, always: false } } }, 'f')
        .before?.['a'],
    ).toBeDefined();
    expect(parseSettings({}, 'f')).toEqual({});
    expect(parseSettings({ testOutput: undefined }, 'f')).toEqual({});
  });

  it('names the file and every key that is wrong, in one error', () => {
    expect(problem({ cacheFailure: true, testOutput: 1 })).toBe(
      'alibi: the settings in alibi.config.ts are not valid:\n' +
        '  "cacheFailure" is not a setting of alibi\n' +
        '  "testOutput" must be true or false',
    );
  });

  it.each([
    [{ wat: 1 }, '"wat" is not a setting of alibi'],
    [{ cacheFailures: 'yes' }, '"cacheFailures" must be true or false'],
    [{ testOutput: 0 }, '"testOutput" must be true or false'],
    [{ transformCache: false }, '"transformCache" is not a setting of alibi'],
    [{ wholeFile: '**/*.ts' }, '"wholeFile" must be a list of globs'],
    [
      { wholeFile: ['a', 3] },
      '"wholeFile[1]" must be a glob, a string that is not empty',
    ],
    [{ alwaysRun: {} }, '"alwaysRun" must be a list of globs'],
    [
      { alwaysRun: [''] },
      '"alwaysRun[0]" must be a glob, a string that is not empty',
    ],
    [{ shadow: 'some' }, `"shadow" must be 'off', 'all' or { share }`],
    [{ shadow: ['all'] }, `"shadow" must be 'off', 'all' or { share }`],
    [{ shadow: { share: 1.5 } }, '"shadow.share" must be a number from 0 to 1'],
    [
      { shadow: { share: -0.1 } },
      '"shadow.share" must be a number from 0 to 1',
    ],
    [{ shadow: { share: NaN } }, '"shadow.share" must be a number from 0 to 1'],
    [
      { shadow: { share: '0.1' } },
      '"shadow.share" must be a number from 0 to 1',
    ],
    [{ shadow: {} }, '"shadow.share" must be a number from 0 to 1'],
    [
      { shadow: { share: 0.1, every: 3 } },
      '"shadow.every" is not part of shadow',
    ],
    [{ before: () => 1 }, '"before" must be an object of named functions'],
    [{ after: [() => 1] }, '"after" must be an object of named functions'],
    [
      { before: { typecheck: 'tsc' } },
      '"before.typecheck" must be a function or { run, always: true }',
    ],
    [
      { after: { build: { always: true } } },
      '"after.build" must be a function or { run, always: true }',
    ],
    [
      { after: { build: { run: (): number => 1, once: true } } },
      '"after.build.once" is not part of a step',
    ],
    [
      { after: { build: { run: (): number => 1, always: 'yes' } } },
      '"after.build.always" must be true or false',
    ],
  ])('%j is an error: %s', (value, says) => {
    expect(problem(value)).toBe(
      `alibi: the settings in alibi.config.ts are not valid:\n  ${says}`,
    );
  });

  it('is an error, with the file, when the value is not an object', () => {
    for (const value of [null, 42, 'x', [], undefined])
      expect(problem(value)).toBe(
        'alibi: alibi.config.ts must give an object of settings',
      );
  });

  it('passes over the keys it is told to ignore, and only those', () => {
    expect(
      parseSettings({ resolve: () => 1, wholeFile: ['a'] }, 'f', ['resolve']),
    ).toEqual({ wholeFile: ['a'] });
    expect(problem({ resolve: () => 1 })).toContain(
      '"resolve" is not a setting of alibi',
    );
  });

  it('reads a list of add-ons as it is given', () => {
    const a = { name: 'angular' };
    const b = { name: 'my-tool-2', part: () => undefined };
    const got = parseSettings({ addons: [a, b] }, 'f');
    expect(got).toEqual({ addons: [a, b] });
    expect(got.addons?.[1]).toBe(b);
    expect(parseSettings({ addons: [] }, 'f')).toEqual({ addons: [] });
  });

  it('refuses an add-on whose name is not lower-case letters, digits and -', () => {
    expect(problem({ addons: [{ name: 'ok' }, { name: 'Angular' }] })).toBe(
      'alibi: the settings in alibi.config.ts are not valid:\n' +
        '  "addons[1].name" must be lower-case letters, digits and -',
    );
    expect(problem({ addons: [{ name: '' }] })).toContain(
      '"addons[0].name" must be lower-case letters, digits and -',
    );
    expect(problem({ addons: [{ name: 'a/b' }] })).toContain(
      '"addons[0].name" must be lower-case letters, digits and -',
    );
    expect(problem({ addons: [{}] })).toContain(
      '"addons[0]" must be an addon, an object with a name',
    );
    expect(problem({ addons: { name: 'a' } })).toContain(
      '"addons" must be a list of addons',
    );
  });

  it('refuses a list that names one add-on twice', () => {
    expect(
      problem({ addons: [{ name: 'a' }, { name: 'b' }, { name: 'a' }] }),
    ).toBe(
      'alibi: the settings in alibi.config.ts are not valid:\n' +
        '  "addons[2].name" repeats "addons[0].name" ("a"): list an addon once',
    );
  });
});

describe('combine', () => {
  it('gives the defaults when neither side says anything', () => {
    expect(combine(undefined, undefined)).toEqual(DEFAULTS);
    expect(combine({}, {})).toEqual(DEFAULTS);
    expect(DEFAULTS).toEqual({
      cacheFailures: true,
      wholeFile: [],
      alwaysRun: [],
      shadow: 'off',
      before: {},
      after: {},
      testOutput: false,
      addons: [],
    });
  });

  it('adds the globs up, so a project can only add runs', () => {
    const r = combine(
      { wholeFile: ['a/**', 'b/**'], alwaysRun: ['x'] },
      { wholeFile: ['b/**', 'c/**'], alwaysRun: [] },
    );
    expect(r.wholeFile).toEqual(['a/**', 'b/**', 'c/**']);
    expect(r.alwaysRun).toEqual(['x']);
    expect(combine(undefined, { alwaysRun: ['y'] }).alwaysRun).toEqual(['y']);
  });

  it("combines steps by name, the project's over the root's", () => {
    const rootLint = () => 'root lint';
    const rootType = () => 'root typecheck';
    const ownType = () => 'own typecheck';
    const build = { run: () => 'build', always: true };
    const r = combine(
      { before: { lint: rootLint, typecheck: rootType }, after: { build } },
      { before: { typecheck: ownType } },
    );
    expect(r.before).toEqual({ lint: rootLint, typecheck: ownType });
    expect(r.after).toEqual({ build });
  });

  it("takes the project's other settings when it gives them, else the root's", () => {
    const root: Settings = {
      cacheFailures: false,
      shadow: 'all',
      testOutput: true,
    };
    expect(combine(root, {})).toMatchObject(root);
    expect(
      combine(root, {
        cacheFailures: true,
        shadow: { share: 0.2 },
        testOutput: false,
      }),
    ).toMatchObject({
      cacheFailures: true,
      shadow: { share: 0.2 },
      testOutput: false,
    });
    expect(combine({}, { cacheFailures: false }).cacheFailures).toBe(false);
  });

  it("takes the project's list of add-ons whole when it gives one, else the root's", () => {
    const a = { name: 'a' };
    const b = { name: 'b' };
    expect(combine({ addons: [a] }, { addons: [b] }).addons).toEqual([b]);
    expect(combine({ addons: [a] }, {}).addons).toEqual([a]);
    expect(combine(undefined, { addons: [b] }).addons).toEqual([b]);
    expect(combine(undefined, undefined).addons).toEqual([]);
  });

  it('lists no add-on when the project gives an empty list', () => {
    expect(combine({ addons: [{ name: 'a' }] }, { addons: [] }).addons).toEqual(
      [],
    );
  });
});

describe('globTest', () => {
  it('matches paths from the workspace root, inside dot-directories too', () => {
    const g = globTest('wholeFile', ['**/*.flow.spec.ts', 'e2e/**'], '/ws');
    expect(g.test('src/a.flow.spec.ts')).toBe(true);
    expect(g.test('.storybook/b.flow.spec.ts')).toBe(true);
    expect(g.test('pkg/.hidden/c.flow.spec.ts')).toBe(true);
    expect(g.test('e2e/deep/x.spec.ts')).toBe(true);
    expect(g.test('src/a.spec.ts')).toBe(false);
    expect(g.notes).toEqual([]);
  });

  it('expands braces exactly and says nothing about them', () => {
    const g = globTest('alwaysRun', ['src/{a,b}.spec.ts'], '/ws');
    expect(g.test('src/a.spec.ts')).toBe(true);
    expect(g.test('src/b.spec.ts')).toBe(true);
    expect(g.test('src/c.spec.ts')).toBe(false);
    expect(g.notes).toEqual([]);
  });

  it('takes every file for a glob it cannot match exactly, and says so once', () => {
    const g = globTest('alwaysRun', ['src/[ab].spec.ts', 'e2e/**'], '/ws');
    expect(g.test('anything/else.ts')).toBe(true);
    expect(g.notes).toEqual([
      'alibi: the glob "src/[ab].spec.ts" in "alwaysRun" cannot be matched exactly, so it covers every file',
    ]);
  });

  it('matches nothing with no globs', () => {
    const g = globTest('wholeFile', [], '/ws');
    expect(g.test('a.spec.ts')).toBe(false);
  });
});

describe('loadSettings, through vite', () => {
  it('looks for these names, in this order', () => {
    expect(CONFIG_NAMES).toEqual([
      'alibi.config.ts',
      'alibi.config.mts',
      'alibi.config.js',
      'alibi.config.mjs',
    ]);
  });

  it('settingsFiles names the files that exist, in that order, which is the order loadSettings reads them in', () => {
    expect(settingsFiles(fixture('none here', {}))).toEqual([]);
    const root = fixture('several', {
      'alibi.config.mjs': 'export default {};\n',
      'alibi.config.ts': 'export default {};\n',
      'alibi.config.json': '{}\n',
    });
    expect(settingsFiles(root)).toEqual([
      'alibi.config.ts',
      'alibi.config.mjs',
    ]);
  });

  it('is no settings when the root has no file', async () => {
    const root = fixture('missing', {});
    expect(await loadSettings(root, VITE)).toEqual({
      path: undefined,
      settings: undefined,
      dependencies: [],
    });
  });

  it('reads plain values, runs a function in before, and names the files it imported', async () => {
    const root = fixture('full', {
      'helper.ts': "export const globs: string[] = ['**/*.flow.spec.ts'];\n",
      'alibi.config.ts': [
        "import { globs } from './helper.ts';",
        'export default {',
        '  cacheFailures: false,',
        '  wholeFile: globs,',
        '  shadow: { share: 0.1 },',
        "  before: { typecheck: (): string => 'typecheck ran' },",
        "  after: { build: { run: () => 'build ran', always: true } },",
        '};',
        '',
      ].join('\n'),
    });
    const got = await loadSettings(root, VITE);
    onTestFinished(() => got.close?.());
    expect(got.path).toBe(join(root, 'alibi.config.ts'));
    expect(got.dependencies).toEqual([join(root, 'helper.ts')]);
    const s = got.settings!;
    expect(s.cacheFailures).toBe(false);
    expect(s.wholeFile).toEqual(['**/*.flow.spec.ts']);
    expect(s.shadow).toEqual({ share: 0.1 });
    const typecheck = s.before?.['typecheck'];
    expect(typeof typecheck === 'function' && typecheck()).toBe(
      'typecheck ran',
    );
    const build = s.after?.['build'];
    expect(typeof build === 'object' && build.always && build.run()).toBe(
      'build ran',
    );
  });

  it('loads the .mjs name as well', async () => {
    const root = fixture('mjs', {
      'alibi.config.mjs': 'export default { testOutput: true };\n',
    });
    const got = await loadSettings(root, VITE);
    onTestFinished(() => got.close?.());
    expect(got.path).toBe(join(root, 'alibi.config.mjs'));
    expect(got.settings).toEqual({ testOutput: true });
  });

  it('is an error with the path when the file throws', async () => {
    const root = fixture('throws', {
      'alibi.config.ts': "throw new Error('broken on purpose');\n",
    });
    const path = join(root, 'alibi.config.ts');
    await expect(loadSettings(root, VITE)).rejects.toThrow(
      `alibi: ${path} cannot be loaded: broken on purpose`,
    );
  });

  it('is an error with the path when the file exports no object', async () => {
    const root = fixture('number', {
      'alibi.config.ts': 'export default 42;\n',
    });
    const path = join(root, 'alibi.config.ts');
    await expect(loadSettings(root, VITE)).rejects.toThrow(
      `alibi: ${path} cannot be loaded: `,
    );
  });

  it('is an error with the path when a setting is wrong', async () => {
    const root = fixture('wrong', {
      'alibi.config.ts': "export default { shadow: 'sometimes' };\n",
    });
    const path = join(root, 'alibi.config.ts');
    await expect(loadSettings(root, VITE)).rejects.toThrow(
      `alibi: the settings in ${path} are not valid:\n  "shadow" must be 'off', 'all' or { share }`,
    );
  });

  it('is an error naming both when the root has two settings files', async () => {
    const root = fixture('two', {
      'alibi.config.ts': 'export default {};\n',
      'alibi.config.js': 'export default {};\n',
    });
    await expect(loadSettings(root, VITE)).rejects.toThrow(
      `alibi: the workspace has more than one settings file: ${join(root, 'alibi.config.ts')}, ${join(root, 'alibi.config.js')}; keep one`,
    );
  });
});
