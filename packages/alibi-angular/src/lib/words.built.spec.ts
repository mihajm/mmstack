import { partShown } from '@mmstack/alibi/addon';
import { envPart } from '@mmstack/alibi/testing';
import { angular } from './angular';
import { BUILT_WORDS, builtRows, builtWords } from './words.built';

/** Every row's sentence of the builder's table for one sample input. */
const SAID: Record<string, string> = {
  'aside unplaced': BUILT_WORDS.aside.unplaced.say({
    kind: 'unplaced',
    project: 'p',
    missing: 'target',
  }),
  'aside unplaced angular': BUILT_WORDS.aside['unplaced angular'].say({
    kind: 'unplaced angular',
    project: 'p',
    missing: 'target',
  }),
  'aside direct': BUILT_WORDS.aside.direct.say({
    kind: 'direct',
    project: 'p',
  }),
  'other not reached': builtWords({
    kind: 'not reached',
    source: '../b/x.ts',
  }),
  'other bundle not seen': builtWords({ kind: 'bundle not seen' }),
  'other inside moved': builtWords({
    kind: 'inside moved',
    project: 'p',
    parts: ['config.testTimeout'],
  }),
  'other step unplaced': builtWords({
    kind: 'step unplaced',
    project: 'p',
    missing: 'target',
  }),
  'other step unplaced angular': builtWords({
    kind: 'step unplaced angular',
    project: 'p',
    missing: 'project',
  }),
  'other step unknown': builtWords({ kind: 'step unknown' }),
  'other step moved': builtWords({ kind: 'step moved' }),
  'other step environment': builtWords({
    kind: 'step environment',
    parts: ['config.testTimeout', 'file pnpm-lock.yaml'],
  }),
  'other step unresolved': builtWords({ kind: 'step unresolved' }),
  'other step settings': builtWords({ kind: 'step settings' }),
  'other step builds': builtWords({ kind: 'step builds', why: 'no store' }),
  'other step owed': builtWords({ kind: 'step owed', files: 2 }),
  'other step unreported': builtWords({ kind: 'step unreported', files: 2 }),
  'other why untrusted': builtWords({
    kind: 'why untrusted',
    file: 'src/a.ts',
    package: 'package.json',
  }),
  'other why cycle': builtWords({
    kind: 'why cycle',
    files: ['src/a.ts', 'src/b.ts'],
    file: 'src/b.ts',
    line: 3,
    reads: 'KA',
    from: 'src/a.ts',
  }),
  'other doctor builder': builtWords({ kind: 'doctor builder', project: 'p' }),
  'other why no environment': builtWords({ kind: 'why no environment' }),
};

const EXPECTED: Record<string, string> = {
  'aside unplaced':
    'project "p" runs under the Angular builder, and no one target of its project.json runs the builder',
  'aside unplaced angular':
    'project "p" runs under the Angular builder, and no one target of it in angular.json runs the builder',
  'aside direct':
    'project "p" runs under the Angular builder started directly, not through @mmstack/alibi-angular:unit-test, so alibi can\'t see the options it was given',
  'other not reached':
    'its bundle holds ../b/x.ts, which alibi did not find it importing, so its record may miss a change',
  'other bundle not seen':
    'alibi did not see its bundle, so it cannot tell what the bundle holds',
  'other inside moved':
    'alibi: the environment of project "p" moved where the step before the build cannot see it (the test setting testTimeout): nothing stored is used in this run',
  'other step unplaced':
    'alibi: the step before the build cannot place project "p" (no one target of its project.json runs the builder), so the build runs and the run decides',
  'other step unplaced angular':
    'alibi: the step before the build cannot place project "p" (angular.json names no such project), so the build runs and the run decides',
  'other step unknown':
    'no run this step started was kept for the project yet, so nothing is decided before the build',
  'other step moved':
    'what the step before the build sees moved since the last run it started (an option, the environment, a version or a file), so the build runs',
  'other step environment':
    'the environment moved since the last run the step before the build started (the test setting testTimeout, pnpm-lock.yaml), so every test runs',
  'other step unresolved':
    'some import of its files has no kept answer of how it resolves (a package it did not import before, or one the kept answers no longer cover), and only the build can answer it, so the build runs and the run decides',
  'other step settings':
    'the alibi settings file changed since the last run, so the build runs',
  'other step builds': 'alibi: the build runs: no store',
  'other step owed':
    'alibi: the run could not report 2 spec files kept out of the build from the store, so the build runs again with every spec file',
  'other step unreported':
    "alibi: couldn't report 2 spec files from the store, so the build runs",
  'other why untrusted':
    'the build holds every spec file and a change to its layout runs every test: src/a.ts is in the package of package.json, which does not declare "sideEffects": false',
  'other why cycle':
    'the build holds every spec file and a change to its layout runs every test: the import cycle of src/a.ts, src/b.ts is entered in an order that follows the files built, and src/b.ts:3 reads KA from src/a.ts while its module loads',
  'other doctor builder':
    'alibi doctor runs spec files in vitest, which project "p" only has inside its build; it cannot examine them',
  'other why no environment':
    'the environment of the last run is not compared here: a variable it read by name that differs when the tests run changes this',
};

describe('the table', () => {
  it('has a sample for every row and no sample without a row', () => {
    expect(Object.keys(SAID).sort()).toEqual(
      builtRows()
        .map((r) => `${r.area} ${r.kind}`)
        .sort(),
    );
  });

  it.each(Object.keys(EXPECTED))('%s says what it should', (row) => {
    expect(SAID[row]).toBe(EXPECTED[row]);
  });

  it("holds every row's sentence character for character: none changes without a failing test", () => {
    expect(Object.keys(EXPECTED).sort()).toEqual(
      builtRows()
        .map((r) => `${r.area} ${r.kind}`)
        .sort(),
    );
    expect(SAID).toEqual(EXPECTED);
  });

  it('holds every row final but the ones listed as not yet worded', () => {
    expect(
      builtRows()
        .filter((r) => r.status !== 'final')
        .map((r) => r.kind),
    ).toEqual([]);
  });
});

describe('fileLines and whyLines', () => {
  it('says which part of a builder project alibi cannot place', () => {
    const said = (missing: 'project' | 'target' | 'tsconfig') =>
      BUILT_WORDS.aside.unplaced.say({
        kind: 'unplaced',
        project: 'p',
        missing,
      });
    expect(said('project')).toBe(
      'project "p" runs under the Angular builder, and no project.json or package.json holds all its spec files',
    );
    expect(said('tsconfig')).toBe(
      'project "p" runs under the Angular builder, and the tsconfig it is built with cannot be read',
    );
  });
});

const LISTED = [angular()];

describe('envPart', () => {
  it('words a part of an add-on by that add-on, and by its name when no listed add-on words it', () => {
    expect(envPart('addon angular')).toEqual({
      kind: 'addon',
      addon: 'angular',
      name: 'addon angular',
    });
    expect(envPart('addon angular file nx.json')).toEqual({
      kind: 'addon file',
      addon: 'angular',
      name: 'addon angular file nx.json',
      path: 'nx.json',
    });
    expect(
      [
        'addon angular: versions',
        'addon angular: option splitting',
        'addon angular: build',
        'addon angular: layout',
        'addon angular: trusted',
        'addon angular file nx.json',
      ].map((n) => partShown(n, LISTED)),
    ).toEqual([
      'builder versions',
      'builder.splitting',
      'builder build',
      'the layout of the build: the spec files and what each reaches',
      'whether every file the spec files reach is in a package that declares "sideEffects": false',
      "nx.json, which the builder's options come from",
    ]);
    expect(partShown('addon angular: layout')).toBe('addon angular: layout');
    expect(partShown('addon other: layout', LISTED)).toBe(
      'addon other: layout',
    );
    expect(
      builtWords({
        kind: 'step environment',
        parts: ['addon angular: trusted'],
        addons: LISTED,
      }),
    ).toBe(
      'the environment moved since the last run the step before the build started (whether every file the spec files reach is in a package that declares "sideEffects": false), so every test runs',
    );
  });
});
