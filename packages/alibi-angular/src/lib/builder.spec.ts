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
import { dirname, join, resolve } from 'node:path';
import type { Plugin } from 'vite';
import { createVitest } from 'vitest/node';
import type { InlineConfig, TestCase, TestRunResult } from 'vitest/node';
import {
  CORE_ENTRIES,
  SOURCE_FACTS,
  addonKey,
  envKey,
  hasher,
  parse,
  places,
  resolveAll,
  specifiers,
  storeDir,
  toolPart,
  tree,
  type SourceMap as BuiltMap,
  type EnvInput,
  type FileSummary,
  type Kept,
  type Pipeline,
  type Project,
} from '@mmstack/alibi/addon';
import {
  toolFiles,
  NATIVE_FACTS,
  knownGlobals,
  alibi,
  type Resolution,
  Session,
  summarize,
} from '@mmstack/alibi/testing';
import {
  angularFolder,
  builderTarget,
  layoutOf,
  projectFolder,
  specsOf,
  underBuilder,
} from './builder';
import { edges, resourceFacts, styleImports } from './angular.edges';
import {
  bundledFile,
  bundledPipeline,
  pathTargets,
  placedInput,
  tsconfigPaths,
  type Disk,
  type Placed,
  type TsPaths,
} from './placed';
import { BUILT_FACTS, keeper } from './bundled';
import { builtMarks } from './platform.built';

const OPTIONS = { known: knownGlobals(true), runnerGlobals: true };

/** A disk held in memory: absolute paths to text. */
function disk(files: Record<string, string>): Disk & {
  read(path: string): Uint8Array | undefined;
} {
  return {
    isFile: (p) => p in files,
    isDir: (p) => Object.keys(files).some((f) => f.startsWith(`${p}/`)),
    text: (p) => files[p],
    real: (p) => p,
    read: (p) => (p in files ? new TextEncoder().encode(files[p]) : undefined),
  };
}

const readOf = (files: Record<string, string>) => (p: string) => files[p];

describe('being under the builder, the project, the spec list', () => {
  it('a project is under the builder when its plugins hold the in-memory provider', () => {
    expect(
      underBuilder([
        { name: 'vite:oxc' },
        { name: 'angular:test-in-memory-provider' },
      ]),
    ).toBe(true);
    expect(underBuilder([{ name: 'vite:oxc' }, { name: 'alibi' }])).toBe(false);
  });

  it('the spec files are the builder’s include, absolute, sorted, once each: an absolute path as it is, a relative one when it names a file', () => {
    const files = new Set(['/w/p/b.spec.ts', '/w/p/[id]/c.spec.ts']);
    const file = (p: string) => files.has(p);
    expect(
      specsOf(
        ['/w/p/b.spec.ts', '**/*.spec.ts', '/w/p/a.spec.ts', '/w/p/b.spec.ts'],
        '/w',
        file,
      ),
    ).toEqual(['/w/p/a.spec.ts', '/w/p/b.spec.ts']);
    expect(
      specsOf(
        ['p/b.spec.ts', '**/*.spec.ts', 'p/[id]/c.spec.ts', '/w/p/b.spec.ts'],
        '/w',
        file,
      ),
    ).toEqual(['/w/p/[id]/c.spec.ts', '/w/p/b.spec.ts']);
  });

  it('the project is the nearest project.json above every spec file, else the nearest package.json', () => {
    const files = {
      '/w/nx.json': '{}',
      '/w/packages/p/project.json': '{}',
      '/w/packages/p/core/package.json': '{}',
      '/w/packages/q/package.json': '{}',
    };
    const specs = [
      '/w/packages/p/src/a.spec.ts',
      '/w/packages/p/core/src/b.spec.ts',
    ];
    expect(projectFolder(specs, '/w', readOf(files))).toBe('/w/packages/p');
    expect(
      projectFolder(['/w/packages/p/core/src/b.spec.ts'], '/w', readOf(files)),
    ).toBe('/w/packages/p');
    expect(
      projectFolder(['/w/packages/q/src/c.spec.ts'], '/w', readOf(files)),
    ).toBe('/w/packages/q');
    expect(
      projectFolder(['/w/elsewhere/d.spec.ts'], '/w', readOf(files)),
    ).toBeUndefined();
  });
});

describe('the builder’s options as files show them', () => {
  const files = {
    '/w/nx.json': JSON.stringify({
      targetDefaults: {
        '@nx/angular:unit-test': { options: { watch: false, isolate: false } },
        test: { options: { runnerConfig: 'shared.mts' } },
      },
    }),
    '/w/packages/p/project.json': JSON.stringify({
      name: 'p',
      targets: {
        build: {
          executor: '@nx/angular:package',
          options: { tsConfig: 'packages/p/tsconfig.lib.json' },
          configurations: { development: { polyfills: ['zone.js'] } },
        },
        test: {
          executor: '@nx/angular:unit-test',
          options: {
            isolate: true,
            splitting: false,
            setupFiles: ['./packages/p/setup.ts'],
            providersFile: 'packages/p/providers.ts',
          },
          configurations: { ci: { splitting: true } },
        },
        other: { executor: '@angular/build:unit-test' },
      },
    }),
    '/w/packages/p/tsconfig.spec.json': '{}',
  };

  it('one targetDefaults entry, as nx picks it, then the target, then its configuration', () => {
    const t = builderTarget(
      '/w',
      '/w/packages/p',
      { target: 'test' },
      readOf(files),
    )!;
    expect(t.options).toEqual({
      watch: false,
      isolate: true,
      splitting: false,
      setupFiles: ['./packages/p/setup.ts'],
      providersFile: 'packages/p/providers.ts',
    });
    expect(t.splitting).toBe(false);
    expect(t.setup).toEqual(['packages/p/setup.ts']);
    expect(t.providers).toBe('packages/p/providers.ts');
    expect(t.files).toEqual(['/w/packages/p/project.json', '/w/nx.json']);
    expect(t.build).toEqual({
      tsConfig: 'packages/p/tsconfig.lib.json',
      polyfills: ['zone.js'],
    });
    const ci = builderTarget(
      '/w',
      '/w/packages/p',
      { target: 'test', configuration: 'ci' },
      readOf(files),
    )!;
    expect([ci.splitting, ci.configuration]).toEqual([true, 'ci']);
  });

  it('targetDefaults: the executor’s key, else the target’s name, else the longest glob; a list with filters is no answer', () => {
    const withDefaults = (targetDefaults: unknown) =>
      builderTarget(
        '/w',
        '/w/packages/p',
        { target: 'test' },
        readOf({ ...files, '/w/nx.json': JSON.stringify({ targetDefaults }) }),
      )?.options['runnerConfig'];
    expect(
      withDefaults({ test: { options: { runnerConfig: 'name.mts' } } }),
    ).toBe('name.mts');
    expect(
      withDefaults({
        't*': { options: { runnerConfig: 'short.mts' } },
        'te*': { options: { runnerConfig: 'long.mts' } },
      }),
    ).toBe('long.mts');
    expect(
      withDefaults({
        'te*': { options: { runnerConfig: 'glob.mts' } },
        test: { options: { runnerConfig: 'name.mts' } },
        '@nx/angular:unit-test': {},
      }),
    ).toBeUndefined();
    expect(
      withDefaults({
        test: [
          { options: { runnerConfig: 'a.mts' } },
          { options: { runnerConfig: 'b.mts' } },
        ],
      }),
    ).toBe('b.mts');
    expect(
      builderTarget(
        '/w',
        '/w/packages/p',
        { target: 'test' },
        readOf({
          ...files,
          '/w/nx.json': JSON.stringify({
            targetDefaults: {
              test: [{ filter: { projects: 'p' }, options: {} }],
            },
          }),
        }),
      ),
    ).toBeUndefined();
  });

  it('the tsconfig: the option, else the project’s tsconfig.spec.json, else the build target’s', () => {
    const t = builderTarget(
      '/w',
      '/w/packages/p',
      { target: 'test' },
      readOf(files),
    )!;
    expect(t.tsConfig).toBe('packages/p/tsconfig.spec.json');
    const without = { ...files } as Record<string, string>;
    delete without['/w/packages/p/tsconfig.spec.json'];
    expect(
      builderTarget('/w', '/w/packages/p', { target: 'test' }, readOf(without))!
        .tsConfig,
    ).toBe('packages/p/tsconfig.lib.json');
  });

  it('the polyfills that are files of the workspace, in order; a package, zone.js or a missing file is none; an ng-packagr build target hands none', () => {
    const polyfillsOf = (executor: string, polyfills: unknown) =>
      builderTarget(
        '/w',
        '/w/packages/p',
        { target: 'test' },
        readOf({
          ...files,
          '/w/packages/p/project.json': JSON.stringify({
            name: 'p',
            targets: {
              build: { executor, options: { polyfills } },
              test: { executor: '@nx/angular:unit-test' },
            },
          }),
          '/w/packages/p/b.ts': '',
          '/w/packages/p/a.js': '',
          '/w/zone.js': '',
        }),
      )!.polyfills;
    const app = '@angular/build:application';
    expect(
      polyfillsOf(app, [
        'packages/p/b.ts',
        'zone.js',
        'tslib',
        './packages/p/a.js',
        'packages/p/gone.ts',
        '@angular/localize/init',
      ]),
    ).toEqual(['packages/p/b.ts', 'packages/p/a.js']);
    expect(polyfillsOf(app, 'packages/p/b.ts')).toEqual([]);
    expect(
      polyfillsOf('@angular/build:ng-packagr', ['packages/p/b.ts']),
    ).toEqual([]);
    expect(polyfillsOf('@nx/angular:package', ['packages/p/b.ts'])).toEqual([
      'packages/p/b.ts',
    ]);
  });

  it('project.json and nx.json are keyed by what reaches the target; a file that does not parse is left to its bytes', () => {
    const nx = {
      targetDefaults: {
        '@nx/angular:unit-test': {
          cache: true,
          inputs: ['default', '^production'],
          options: { watch: false },
        },
        '@nx/angular:package': { inputs: ['production'] },
        '@nx/oxlint:lint': { inputs: ['default'] },
      },
      namedInputs: {
        default: ['{projectRoot}/**/*', 'sharedGlobals'],
        production: ['default', '!{projectRoot}/x'],
        sharedGlobals: [],
        lintOnly: ['{projectRoot}/.oxlintrc'],
      },
      generators: { '@nx/angular:library': { linter: 'none' } },
      plugins: [{ plugin: '@nx/oxlint', options: { targetName: 'lint' } }],
    };
    const project = JSON.parse(files['/w/packages/p/project.json']) as {
      targets: Record<string, Record<string, unknown>>;
    } & Record<string, unknown>;
    const fields = (
      n: unknown,
      p: unknown = project,
      raw?: Record<string, string>,
    ) =>
      builderTarget(
        '/w',
        '/w/packages/p',
        { target: 'test' },
        readOf({
          ...files,
          '/w/nx.json': JSON.stringify(n),
          '/w/packages/p/project.json': JSON.stringify(p),
          ...raw,
        }),
      )!.fields;
    const base = fields(nx);
    expect(Object.keys(base).sort()).toEqual([
      '/w/nx.json',
      '/w/packages/p/project.json',
    ]);
    const td = nx.targetDefaults;
    const same: [string, unknown, unknown][] = [
      [
        'another entry',
        {
          ...nx,
          targetDefaults: { ...td, '@nx/oxlint:lint': { cache: true } },
        },
        project,
      ],
      ['generators', { ...nx, generators: {} }, project],
      ['plugins', { ...nx, plugins: [] }, project],
      [
        'an input no entry names',
        { ...nx, namedInputs: { ...nx.namedInputs, lintOnly: [] } },
        project,
      ],
      ['nxCloudId', { ...nx, nxCloudId: 'x' }, project],
      ['tags', nx, { ...project, tags: ['scope:x'] }],
      ['implicitDependencies', nx, { ...project, implicitDependencies: ['q'] }],
      ['release', nx, { ...project, release: { version: {} } }],
      ['project generators', nx, { ...project, generators: { a: {} } }],
      [
        'another target',
        nx,
        {
          ...project,
          targets: {
            ...project.targets,
            other: { executor: '@angular/build:unit-test', options: { a: 1 } },
          },
        },
      ],
    ];
    for (const [what, n, p] of same)
      expect([what, fields(n, p)]).toEqual([what, base]);
    const moved: [string, unknown, unknown, string][] = [
      [
        'the picked entry',
        {
          ...nx,
          targetDefaults: {
            ...td,
            '@nx/angular:unit-test': {
              ...td['@nx/angular:unit-test'],
              options: { watch: false, quiet: true },
            },
          },
        },
        project,
        '/w/nx.json',
      ],
      [
        "the build target's entry",
        {
          ...nx,
          targetDefaults: {
            ...td,
            '@nx/angular:package': { options: { preserveSymlinks: true } },
          },
        },
        project,
        '/w/nx.json',
      ],
      [
        'a named input the entry names',
        { ...nx, namedInputs: { ...nx.namedInputs, sharedGlobals: ['x'] } },
        project,
        '/w/nx.json',
      ],
      [
        'the test target',
        nx,
        {
          ...project,
          targets: {
            ...project.targets,
            test: { ...project.targets['test'], inputs: ['default'] },
          },
        },
        '/w/packages/p/project.json',
      ],
      [
        'the build target',
        nx,
        {
          ...project,
          targets: {
            ...project.targets,
            build: { ...project.targets['build'], defaultConfiguration: 'x' },
          },
        },
        '/w/packages/p/project.json',
      ],
      [
        'sourceRoot',
        nx,
        { ...project, sourceRoot: 'packages/p/lib' },
        '/w/packages/p/project.json',
      ],
      [
        'i18n',
        nx,
        { ...project, i18n: { sourceLocale: 'de' } },
        '/w/packages/p/project.json',
      ],
    ];
    for (const [what, n, p, file] of moved) {
      const got = fields(n, p);
      const differ = Object.keys(base).filter((k) => got[k] !== base[k]);
      expect([what, differ]).toEqual([what, [file]]);
    }
    expect(
      fields(undefined, project, { '/w/nx.json': '{ "targetDefaults": ' }),
    ).toEqual({
      '/w/packages/p/project.json': base['/w/packages/p/project.json'],
    });
  });

  it('the ng-package.json the build target names is a builder file; none when it names none', () => {
    const project = JSON.parse(files['/w/packages/p/project.json']) as {
      targets: Record<string, { options?: Record<string, unknown> }>;
    } & Record<string, unknown>;
    const named = {
      ...project,
      targets: {
        ...project.targets,
        build: {
          ...project.targets['build'],
          options: {
            ...project.targets['build']!.options,
            project: 'packages/p/ng-package.json',
          },
        },
      },
    };
    const t = builderTarget(
      '/w',
      '/w/packages/p',
      { target: 'test' },
      readOf({ ...files, '/w/packages/p/project.json': JSON.stringify(named) }),
    )!;
    expect(t.files).toEqual([
      '/w/packages/p/project.json',
      '/w/nx.json',
      '/w/packages/p/ng-package.json',
    ]);
    expect(Object.keys(t.fields)).not.toContain(
      '/w/packages/p/ng-package.json',
    );
    expect(
      builderTarget('/w', '/w/packages/p', { target: 'test' }, readOf(files))!
        .files,
    ).toEqual(['/w/packages/p/project.json', '/w/nx.json']);
  });

  it('two builder targets and none named: no answer; a target that is no builder target: none', () => {
    expect(
      builderTarget('/w', '/w/packages/p', {}, readOf(files)),
    ).toBeUndefined();
    expect(
      builderTarget('/w', '/w/packages/p', { target: 'build' }, readOf(files)),
    ).toBeUndefined();
  });

  it('a list of configurations is taken as one name: no configuration of it is laid', () => {
    const t = builderTarget(
      '/w',
      '/w/packages/p',
      { target: 'test', configuration: 'ci,ci' },
      readOf(files),
    )!;
    expect([t.splitting, t.configuration]).toEqual([false, undefined]);
  });
});

describe('the builder’s options as angular.json shows them', () => {
  type Entry = Record<string, unknown> & {
    architect: Record<string, Record<string, unknown>>;
  };
  const p: Entry = {
    projectType: 'library',
    root: 'projects/p',
    sourceRoot: 'projects/p/src',
    prefix: 'lib',
    architect: {
      build: {
        builder: '@angular/build:application',
        options: {
          tsConfig: 'projects/p/tsconfig.lib.json',
          polyfills: ['zone.js'],
        },
        configurations: {
          development: {
            polyfills: ['projects/p/b.ts', 'zone.js', 'projects/p/gone.ts'],
          },
          ci: { polyfills: [] },
        },
        defaultConfiguration: 'development',
      },
      test: {
        builder: '@angular/build:unit-test',
        options: {
          isolate: true,
          splitting: false,
          setupFiles: ['./projects/p/setup.ts'],
          providersFile: 'projects/p/providers.ts',
        },
        configurations: {
          ci: { splitting: true, reporters: ['dot'] },
          local: { reporters: ['default'] },
        },
      },
      lint: { builder: '@angular-eslint/builder:lint', options: {} },
    },
  };
  const q: Entry = {
    root: 'projects/q',
    architect: { test: { builder: '@angular/build:unit-test', options: {} } },
  };
  const ng = (
    entry: Record<string, unknown> = p,
    more: Record<string, unknown> = {},
  ) => ({
    $schema: './node_modules/@angular/cli/lib/config/schema.json',
    version: 1,
    cli: { analytics: false },
    newProjectRoot: 'projects',
    ...more,
    projects: { p: entry, q, ...(more['projects'] as object) },
  });
  const files = (workspace: unknown = ng()) => ({
    '/w/package.json': '{}',
    '/w/angular.json': JSON.stringify(workspace),
    '/w/projects/p/tsconfig.spec.json': '{}',
    '/w/projects/p/b.ts': '',
  });
  const of = (
    o: Parameters<typeof builderTarget>[2] = {},
    read = readOf(files()),
  ) =>
    builderTarget(
      '/w',
      '/w/projects/p',
      { project: 'p', layout: 'angular', ...o },
      read,
    );
  const withTest = (test: Record<string, unknown>) => ({
    ...p,
    architect: { ...p.architect, test: { ...p.architect['test'], ...test } },
  });

  it('the target that runs the builder, under architect or targets: its options, a configuration, the default one, a list of them in order', () => {
    const t = of()!;
    expect([t.target, t.executor, t.configuration]).toEqual([
      'test',
      '@angular/build:unit-test',
      undefined,
    ]);
    expect(t.options).toEqual({
      isolate: true,
      splitting: false,
      setupFiles: ['./projects/p/setup.ts'],
      providersFile: 'projects/p/providers.ts',
    });
    expect(t.fileOptions).toEqual(t.options);
    const { architect, ...rest } = p;
    const targets = of({}, readOf(files(ng({ ...rest, targets: architect }))));
    expect(targets?.options).toEqual(t.options);
    const ci = of({ configuration: 'ci' })!;
    expect([ci.splitting, ci.configuration, ci.options['reporters']]).toEqual([
      true,
      'ci',
      ['dot'],
    ]);
    const both = of({ configuration: 'ci,local' })!;
    expect([both.configuration, both.options['reporters']]).toEqual([
      'ci,local',
      ['default'],
    ]);
    const turned = of({ configuration: 'local, ci' })!;
    expect([turned.configuration, turned.options['reporters']]).toEqual([
      'local,ci',
      ['dot'],
    ]);
    const byDefault = of(
      {},
      readOf(files(ng(withTest({ defaultConfiguration: 'ci' })))),
    )!;
    expect([byDefault.configuration, byDefault.splitting]).toEqual([
      'ci',
      true,
    ]);
  });

  it('the build target: its options and configuration, its polyfill files, its ng-package.json; an ng-packagr build target hands no polyfills', () => {
    const t = of()!;
    expect(t.build).toEqual({
      tsConfig: 'projects/p/tsconfig.lib.json',
      polyfills: ['projects/p/b.ts', 'zone.js', 'projects/p/gone.ts'],
    });
    expect(t.polyfills).toEqual(['projects/p/b.ts']);
    expect(t.files).toEqual(['/w/angular.json']);
    const named = (buildTarget: string) =>
      of({ handed: { buildTarget } })!.build;
    expect(named('p:build:ci')['polyfills']).toEqual([]);
    expect(named('::ci')['polyfills']).toEqual([]);
    expect(named('q:build')).toEqual({});
    const packaged = {
      ...p,
      architect: {
        ...p.architect,
        build: {
          builder: '@angular/build:ng-packagr',
          options: {
            project: 'projects/p/ng-package.json',
            polyfills: ['projects/p/b.ts'],
          },
        },
      },
    };
    const lib = of({}, readOf(files(ng(packaged))))!;
    expect(lib.polyfills).toEqual([]);
    expect(lib.files).toEqual([
      '/w/angular.json',
      '/w/projects/p/ng-package.json',
    ]);
    expect(Object.keys(lib.fields)).toEqual(['/w/angular.json']);
  });

  it('the tsconfig, the providers file and the setup files; the handed options over the file’s', () => {
    const t = of()!;
    expect([t.tsConfig, t.providers, t.setup]).toEqual([
      'projects/p/tsconfig.spec.json',
      'projects/p/providers.ts',
      ['projects/p/setup.ts'],
    ]);
    const handed = {
      tsConfig: 'projects/p/tsconfig.other.json',
      setupFiles: ['projects/p/other.ts'],
    };
    const h = of({ handed })!;
    expect(h.options).toEqual(handed);
    expect(h.fileOptions).toEqual(t.fileOptions);
    expect([h.tsConfig, h.providers, h.setup]).toEqual([
      'projects/p/tsconfig.other.json',
      undefined,
      ['projects/p/other.ts'],
    ]);
    const without = files() as Record<string, string>;
    delete without['/w/projects/p/tsconfig.spec.json'];
    expect(of({}, readOf(without))!.tsConfig).toBe(
      'projects/p/tsconfig.lib.json',
    );
  });

  it('angular.json is keyed by this project’s entry and what the workspace adds to it; another project’s entry moves nothing', () => {
    const fields = (workspace: unknown) =>
      of({}, readOf(files(workspace)))!.fields;
    const base = fields(ng());
    expect(Object.keys(base)).toEqual(['/w/angular.json']);
    const same: [string, unknown][] = [
      [
        'another project',
        ng(p, { projects: { q: { ...q, prefix: 'x', root: 'projects/x' } } }),
      ],
      ['a project added', ng(p, { projects: { r: { root: 'projects/r' } } })],
      ['$schema', { ...ng(), $schema: 'other.json' }],
      ['version', { ...ng(), version: 2 }],
      [
        'another target',
        ng({
          ...p,
          architect: { ...p.architect, lint: { builder: 'x:lint' } },
        }),
      ],
    ];
    for (const [what, w] of same)
      expect([what, fields(w)]).toEqual([what, base]);
    const moved: [string, unknown][] = [
      ['the test target', ng(withTest({ options: { isolate: false } }))],
      [
        'the build target',
        ng({
          ...p,
          architect: {
            ...p.architect,
            build: { ...p.architect['build'], defaultConfiguration: 'ci' },
          },
        }),
      ],
      ['sourceRoot', ng({ ...p, sourceRoot: 'projects/p/lib' })],
      ['prefix', ng({ ...p, prefix: 'app' })],
      [
        'an extension of the project',
        ng({ ...p, i18n: { sourceLocale: 'de' } }),
      ],
      ['an extension of the workspace', ng(p, { cli: { cache: false } })],
      ['newProjectRoot', ng(p, { newProjectRoot: 'libs' })],
    ];
    for (const [what, w] of moved) {
      const got = fields(w)['/w/angular.json'];
      expect([what, typeof got, got === base['/w/angular.json']]).toEqual([
        what,
        'string',
        false,
      ]);
    }
  });

  it('no answer without the project’s name, for a project angular.json does not name, or for two builder targets and none named', () => {
    expect(of({ project: undefined })).toBeUndefined();
    expect(of({ project: 'none' })).toBeUndefined();
    expect(of({ target: 'lint' })).toBeUndefined();
    const two = ng({
      ...p,
      architect: { ...p.architect, again: p.architect['test']! },
    });
    expect(of({}, readOf(files(two)))).toBeUndefined();
    expect(of({ target: 'again' }, readOf(files(two)))?.target).toBe('again');
  });

  it('the project’s folder is its root in angular.json, by its name, where walking up from its spec files finds another', () => {
    const read = readOf({
      ...files(ng(p, { projects: { app: { root: '' } } })),
    });
    expect(angularFolder('/w', 'p', read)).toBe('/w/projects/p');
    expect(angularFolder('/w', 'app', read)).toBe('/w');
    expect(angularFolder('/w', 'none', read)).toBeUndefined();
    expect(projectFolder(['/w/projects/p/src/a.spec.ts'], '/w', read)).toBe(
      '/w',
    );
  });

  it('the reader: nx.json at the root is nx’s, else angular.json or .angular.json is the Angular CLI’s; a project only in angular.json beside nx.json is not placed', () => {
    const layout = (names: string[]) =>
      layoutOf(
        '/w',
        readOf(Object.fromEntries(names.map((n) => [`/w/${n}`, '{}']))),
      );
    expect(layout(['nx.json'])).toBe('nx');
    expect(layout(['angular.json'])).toBe('angular');
    expect(layout(['.angular.json'])).toBe('angular');
    expect(layout(['nx.json', 'angular.json'])).toBe('nx');
    expect(layout([])).toBe('nx');
    const dot = readOf({
      '/w/.angular.json': JSON.stringify(ng()),
      '/w/projects/p/tsconfig.spec.json': '{}',
    });
    expect(
      builderTarget('/w', '/w/projects/p', { project: 'p' }, dot)?.files,
    ).toEqual(['/w/.angular.json']);
    const both = readOf({ ...files(), '/w/nx.json': '{}' });
    expect(
      builderTarget('/w', '/w/projects/p', { project: 'p' }, both),
    ).toBeUndefined();
  });
});

describe('resolution as the bundler makes it', () => {
  const at = (names: string[]) =>
    disk(Object.fromEntries(names.map((n) => [`/c/${n}`, 'export {};'])));

  it.each([
    ['./d.js', ['d.js', 'd.ts'], 'd.js'],
    ['./w.ts', ['w.ts.ts'], 'w.ts.ts'],
    ['./a', ['a.js', 'a.ts'], 'a.ts'],
    ['./i', ['i.tsx', 'i.ts'], 'i.ts'],
    ['./zz.js', ['zz.ts', 'zz.js.ts'], 'zz.js.ts'],
    ['./c.js', ['c.ts'], 'c.ts'],
    ['./u.js', ['u.tsx'], 'u.tsx'],
    ['./s.mjs', ['s.mts'], 's.mts'],
    ['./r.cjs', ['r.cts'], 'r.cts'],
    ['./q', ['q/index.js', 'q/index.ts'], 'q/index.ts'],
    ['./dd', ['dd/index.ts', 'dd.ts'], 'dd.ts'],
    ['./j', ['j.json'], undefined],
    ['./r', ['r.cts'], undefined],
    ['./v', ['v.jsx'], undefined],
  ])('%s among %j is %s, as esbuild 0.28 answered', (spec, names, want) => {
    expect(bundledFile(`/c/${spec.slice(2)}`, at(names))).toBe(
      want && `/c/${want}`,
    );
  });

  it('a folder’s package.json main fields come first, in the bundler’s order, then its index', () => {
    const d = disk({
      '/c/p2/package.json': JSON.stringify({ main: 'b.ts', module: 'm.ts' }),
      '/c/p2/b.ts': '',
      '/c/p2/m.ts': '',
      '/c/p2/index.ts': '',
      '/c/p3/package.json': JSON.stringify({ main: 'nothere.ts' }),
      '/c/p3/index.ts': '',
    });
    expect(bundledFile('/c/p2', d)).toBe('/c/p2/m.ts');
    expect(bundledFile('/c/p3', d)).toBe('/c/p3/index.ts');
  });

  it('paths: the exact key, else the longest prefix; each target in order; none found is no answer', () => {
    const p = {
      base: '/c',
      paths: {
        '@c/one': ['./lib/one/src/index.ts'],
        '@c/two/*': ['./lib/two/src/*'],
        '@c/*': ['./lib/missing/*', './lib/one/src/*'],
      },
    };
    expect(pathTargets('@c/one', p)).toEqual(['/c/lib/one/src/index.ts']);
    expect(pathTargets('@c/two/deep', p)).toEqual(['/c/lib/two/src/deep']);
    expect(pathTargets('@c/sub', p)).toEqual([
      '/c/lib/missing/sub',
      '/c/lib/one/src/sub',
    ]);
    expect(pathTargets('react', p)).toBeUndefined();
  });

  it('tsconfig paths through an extends chain: the last config that sets them, from its folder or baseUrl', () => {
    const files = {
      '/w/tsconfig.base.json': JSON.stringify({
        compilerOptions: { paths: { '@m/a': ['./packages/a/src/index.ts'] } },
      }),
      '/w/packages/p/tsconfig.json':
        '{ "extends": "../../tsconfig.base.json" }',
      '/w/tsconfig.spec.json': '{ "compilerOptions": { "types": ["node"] } }',
      '/w/packages/p/tsconfig.spec.json':
        '{ "extends": ["./tsconfig.json", "../../tsconfig.spec.json"] }',
      '/w/packages/q/tsconfig.json': JSON.stringify({
        extends: '../../tsconfig.base',
        compilerOptions: { baseUrl: 'src', paths: { '@m/*': ['*'] } },
      }),
      '/w/packages/r/tsconfig.json': '{ "extends": "@tsconfig/strictest" }',
    };
    expect(
      tsconfigPaths('/w/packages/p/tsconfig.spec.json', readOf(files)),
    ).toEqual({
      base: '/w',
      paths: { '@m/a': ['./packages/a/src/index.ts'] },
    });
    expect(tsconfigPaths('/w/packages/q/tsconfig.json', readOf(files))).toEqual(
      {
        base: '/w/packages/q/src',
        paths: { '@m/*': ['*'] },
      },
    );
    expect(
      tsconfigPaths('/w/packages/r/tsconfig.json', readOf(files)),
    ).toBeUndefined();
  });
});

/** A workspace in memory: one project at `/w/packages/a`, a sibling package `@m/b` mapped through paths. */
async function bundledProject(
  files: Record<string, string>,
  facts: Project['facts'] = BUILT_FACTS,
): Promise<Project> {
  const all: Record<string, string> = {
    '/w/tsconfig.base.json': JSON.stringify({
      compilerOptions: { paths: { '@m/b': ['./packages/b/src/index.ts'] } },
    }),
    ...files,
  };
  const d = disk(all);
  const root = '/w/packages/a';
  const summaries = new Map<string, FileSummary | 'does not parse'>();
  const summaryOf = (abs: string) => {
    const key = abs.startsWith(`${root}/`)
      ? abs.slice(root.length + 1)
      : `../${abs.slice('/w/packages/'.length)}`;
    const parsed = parse(key, all[abs] ?? '');
    return parsed && summarize(parsed, { ...OPTIONS, named: [edges] });
  };
  for (const abs of Object.keys(all))
    if (abs.startsWith(`${root}/`) && abs.endsWith('.ts'))
      summaries.set(
        abs.slice(root.length + 1),
        summaryOf(abs) ?? 'does not parse',
      );
  const base: Pipeline = {
    ask: async () => null,
    externalized: () => true,
    read: d.read,
    specifiers: (abs) => {
      const s = summaryOf(abs);
      return s ? specifiers(s) : [];
    },
  };
  const pairs: [string, string][] = [];
  for (const [key, s] of summaries)
    if (s !== 'does not parse')
      for (const spec of specifiers(s)) pairs.push([key, spec]);
  const res = await resolveAll({
    root,
    workspace: '/w',
    env: 'e',
    files: [...summaries.keys()],
    pairs,
    pipeline: bundledPipeline(
      base,
      tsconfigPaths('/w/tsconfig.base.json', d.text),
      d,
    ),
  });
  for (const key of res.reached)
    summaries.set(
      key,
      summaryOf(`/w/packages/${key.slice(3)}`) ?? 'does not parse',
    );
  const p: Project = {
    files: summaries,
    resolve: res.targets,
    specs: [...summaries.keys()].filter((k) => k.endsWith('.spec.ts')),
    setup: [],
    facts,
  };
  p.named = resourceFacts(root, p.files, d.read);
  return p;
}

/** The closure of every function the spec file's first test runs, with the spec's load program. */
function seen(p: Project, spec = 'src/a.spec.ts') {
  const t = tree(p);
  const test = t.registered(spec)[0]!;
  const { modules, text } = t.loadProgram([spec]);
  return {
    t,
    closure: t.closure([test, ...t.fnUnit.values()], [], modules),
    load: text,
  };
}

describe('the tree under the builder', () => {
  it('the facts of built code are the ones the core’s specs take for bundled code', () => {
    expect(BUILT_FACTS).toEqual(NATIVE_FACTS);
  });

  it('an import of another workspace package reaches its source through tsconfig paths', async () => {
    const p = await bundledProject({
      '/w/packages/a/src/a.spec.ts':
        "import { bv } from '@m/b';\nit('t', () => bv());\n",
      '/w/packages/b/src/index.ts': 'export const bv = () => 1;\n',
    });
    expect(p.resolve.get('src/a.spec.ts\n@m/b')).toEqual({
      k: 'file',
      path: '../b/src/index.ts',
    });
    const { t, closure } = seen(p);
    expect(closure.has('decl:../b/src/index.ts#bv')).toBe(true);
    expect([...t.reaches(['src/a.spec.ts'])].sort()).toEqual([
      '../b/src/index.ts',
      'src/a.spec.ts',
    ]);
  });

  it('a namespace under the bundler lists its names sorted: an order change is none, a new name is one', async () => {
    const files = (d: string) => ({
      '/w/packages/a/src/a.spec.ts':
        "import * as ns from './ns';\nit('t', () => Object.keys(ns));\n",
      '/w/packages/a/src/ns.ts': "export * from './d';\nexport * from './e';\n",
      '/w/packages/a/src/d.ts': d,
      '/w/packages/a/src/e.ts': 'export const ea = 1;\n',
    });
    const names = async (d: string, facts: Project['facts']) =>
      seen(await bundledProject(files(d), facts)).closure.get(
        'exports:src/ns.ts',
      );
    expect(
      await names('export const zb = 1;\nexport const da = 1;\n', BUILT_FACTS),
    ).toBe('da,ea,zb');
    expect(
      await names('export const da = 1;\nexport const zb = 1;\n', BUILT_FACTS),
    ).toBe('da,ea,zb');
    expect(
      await names(
        'export const da = 1;\nexport const zb = 1;\nexport const dc = 1;\n',
        BUILT_FACTS,
      ),
    ).toBe('da,dc,ea,zb');
    expect(
      await names('export const zb = 1;\nexport const da = 1;\n', SOURCE_FACTS),
    ).toBe('zb,da,ea');
  });

  it('an enum read in another file: the closure names the enum’s declaration, so an edit of a member is seen', async () => {
    const files = (green: number) => ({
      '/w/packages/a/src/a.spec.ts':
        "import { pick } from './user';\nit('t', () => pick());\n",
      '/w/packages/a/src/user.ts':
        "import { Color } from './defs';\nexport function pick() { return Color.Green; }\n",
      '/w/packages/a/src/defs.ts': `export enum Color { Red = 1, Green = ${green} }\n`,
    });
    const reader = async (green: number) => {
      const t = tree(await bundledProject(files(green)));
      return t.closure(
        [
          t.fnAt(
            'src/user.ts',
            files(green)['/w/packages/a/src/user.ts'].indexOf('function pick'),
          )!,
        ],
        [],
        [],
      );
    };
    const before = await reader(2);
    const after = await reader(3);
    expect(before.has('decl:src/defs.ts#Color')).toBe(true);
    expect(before.get('decl:src/defs.ts#Color')).not.toBe(
      after.get('decl:src/defs.ts#Color'),
    );
  });
});

describe('templates and styles a decorator names', () => {
  const component = (meta: string) =>
    `import { Component } from '@angular/core';\n@Component({ selector: 'x', ${meta} })\nexport class C {}\n`;
  const files = (
    meta: string,
    css = '.a { color: red; }',
    html = '<p>a</p>',
  ) => ({
    '/w/packages/a/src/a.spec.ts':
      "import { C } from './c';\nit('t', () => new C());\n",
    '/w/packages/a/src/c.ts': component(meta),
    '/w/packages/a/src/c.html': html,
    '/w/packages/a/src/c.css': css,
    '/w/packages/a/src/base.css': '.b {}',
  });

  it('a template file and a style file are facts of the class, by content, under the bundler only', async () => {
    const meta = "templateUrl: './c.html', styleUrl: './c.css'";
    const load = async (
      css: string,
      html: string,
      facts: Project['facts'] = BUILT_FACTS,
    ) => seen(await bundledProject(files(meta, css, html), facts)).load;
    const base = await load('.a {}', '<p>a</p>');
    expect(await load('.a { color: blue; }', '<p>a</p>')).not.toBe(base);
    expect(await load('.a {}', '<p>b</p>')).not.toBe(base);
    expect(await load('.a {}', '<p>a</p>')).toBe(base);
    expect(await load('.a { color: blue; }', '<p>b</p>', SOURCE_FACTS)).toBe(
      await load('.a {}', '<p>a</p>', SOURCE_FACTS),
    );
    const t = tree(await bundledProject(files(meta)));
    expect([...t.reaches(['src/a.spec.ts'])]).toEqual(
      expect.arrayContaining(['src/c.html', 'src/c.css']),
    );
    expect(t.alwaysFile('src/a.spec.ts')).toBe(false);
  });

  it('a name that is no literal makes every spec file that loads the class always run', async () => {
    const t = tree(
      await bundledProject(
        files("templateUrl: TEMPLATE, styleUrls: ['./c.css']"),
      ),
    );
    expect(t.alwaysFile('src/a.spec.ts')).toBe(true);
    const plain = tree(
      await bundledProject(files('templateUrl: TEMPLATE'), SOURCE_FACTS),
    );
    expect(plain.alwaysFile('src/a.spec.ts')).toBe(false);
  });

  it('a style that imports another makes every spec file that loads the class always run', async () => {
    const meta = "styleUrls: ['./c.css']";
    expect(
      tree(
        await bundledProject(files(meta, "@import './base.css';\n.a {}")),
      ).alwaysFile('src/a.spec.ts'),
    ).toBe(true);
    expect(
      tree(await bundledProject(files(meta, '.a {}'))).alwaysFile(
        'src/a.spec.ts',
      ),
    ).toBe(false);
    expect(styleImports('@use "sass:math";')).toBe(true);
    expect(styleImports('.a { background: url(x.png) }')).toBe(false);
  });

  it('the summary names them as written; a spread, a computed key or a bare argument is unreadable', () => {
    const of = (text: string) => edges.names(parse('c.ts', text)!);
    expect(
      of(
        component("templateUrl: './c.html', styleUrls: ['./a.css', `./b.css`]"),
      ),
    ).toEqual({
      names: ['./c.html', './a.css', './b.css'],
      unreadable: false,
    });
    expect(of(component("styleUrl: './c.css', ...more"))).toEqual({
      names: ['./c.css'],
      unreadable: true,
    });
    expect(of(component("['template' + 'Url']: './c.html'"))?.unreadable).toBe(
      true,
    );
    expect(of('@Component(meta)\nclass C {}\n')).toEqual({
      names: [],
      unreadable: true,
    });
    expect(of(component("template: '<p></p>'"))).toBeUndefined();
  });

  it('an inline style named by a constant of the same file is read through the constant; any other name is unreadable', () => {
    const of = (before: string, styles: string) =>
      edges.names(
        parse(
          'c.ts',
          `${before}\n${component(`template: '<p></p>', styles: ${styles}`)}`,
        )!,
      );
    const unreadable = { names: [], unreadable: true };
    expect(of("const S = '.a {}';", 'S')).toBeUndefined();
    expect(
      of('const S = `\n  :host { display: contents; }\n`;', 'S'),
    ).toBeUndefined();
    expect(of("const S = '.a {}';", '[S]')).toBeUndefined();
    expect(of("const S = ['.a {}', `.b {}`];", 'S')).toBeUndefined();
    expect(
      of("const A = '.a {}';\nconst S = [A, '.b {}'];", 'S'),
    ).toBeUndefined();
    expect(of("export const S = '.a {}';", 'S')).toBeUndefined();
    expect(of('const S = \'@use "./theme";\';', 'S')).toEqual(unreadable);
    expect(of("const S = '.a {}';", '[S, \'@import "./b.css";\']')).toEqual(
      unreadable,
    );
    expect(of("let S = '.a {}';", 'S')).toEqual(unreadable);
    expect(of("var S = '.a {}';", 'S')).toEqual(unreadable);
    expect(of("import { S } from './styles';", 'S')).toEqual(unreadable);
    expect(of('const S = styleOf();', 'S')).toEqual(unreadable);
    expect(of('const c = 1;\nconst S = `.a { width: ${c}px; }`;', 'S')).toEqual(
      unreadable,
    );
    expect(
      edges.names(
        parse(
          'c.ts',
          "const S = '.a {}';\nfunction make() {\n  const S = '@use \"./t\";';\n  @Component({ template: '', styles: S })\n  class C {}\n  return C;\n}\n",
        )!,
      ),
    ).toEqual(unreadable);
    expect(
      edges.names(
        parse(
          'c.ts',
          "const S = '.a {}';\n@Component({ template: '<a></a>', styles: S })\nclass A {}\n@Component({ template: '<b></b>', styles: S })\nclass B {}\n",
        )!,
      ),
    ).toBeUndefined();
  });

  it('an inline style that pulls in another file, or one that is no literal, is unreadable; a plain one names nothing', async () => {
    const of = (meta: string) =>
      edges.names(parse('c.ts', component(`template: '<p></p>', ${meta}`))!);
    expect(of("styles: ['.a { color: red; }']")).toBeUndefined();
    expect(of('styles: `.a { color: red; }`')).toBeUndefined();
    expect(of("styles: ['.a { background: url(x.png) }']")).toBeUndefined();
    const unreadable = { names: [], unreadable: true };
    expect(
      of('styles: [\'@use "./theme" as t; :host { color: t.$c; }\']'),
    ).toEqual(unreadable);
    expect(of('styles: "@import \'./theme.css\';\\n.a {}"')).toEqual(
      unreadable,
    );
    expect(of("styles: ['.a {}', `@forward './theme';`]")).toEqual(unreadable);
    for (const value of [
      'STYLES',
      '[STYLE]',
      'styleOf()',
      '[`.a { color: ${c}; }`]',
      "['.a {}', ...more]",
    ])
      expect(of(`styles: ${value}`), value).toEqual(unreadable);
    expect(
      edges.names(
        parse(
          'c.ts',
          component("templateUrl: './c.html', styles: ['@use \"x\";']"),
        )!,
      ),
    ).toEqual({ names: ['./c.html'], unreadable: true });
    const t = async (style: string) =>
      tree(
        await bundledProject(files(`template: '<p></p>', styles: [${style}]`)),
      ).alwaysFile('src/a.spec.ts');
    expect(await t('\'@import "./base.css"; .a {}\'')).toBe(true);
    expect(await t("'.a {}'")).toBe(false);
  });
});

describe('the lookups for built code mapped back to source', () => {
  const text = [
    "import { x } from './x';",
    'let count = 0;',
    'const fixed = 2;',
    "@Component({ template: '<p></p>' })",
    'export class Top { go() { count++; return x; } }',
    'export function make() {',
    '  class Inner { y = 1; }',
    '  return new Inner();',
    '}',
    "it('t', () => make());",
    "describe('d', () => {",
    '  let local = 0;',
    "  it('u', () => { local++; });",
    '});',
    '',
  ].join('\n');

  it('a function by its start, a class statement by an offset inside it, a binding by its identifier', async () => {
    const p = await bundledProject({
      '/w/packages/a/src/a.spec.ts': text,
      '/w/packages/a/src/x.ts':
        'export let x = 1;\nexport const bump = () => { x++; };\n',
    });
    const t = tree(p);
    const pl = places(parse('src/a.spec.ts', text)!);
    const make = text.indexOf('function make');
    expect(t.fnAt('src/a.spec.ts', make)).toBe('fn:src/a.spec.ts#make');
    const header = text.indexOf('Top {');
    expect(t.classAt('src/a.spec.ts', header, pl)).toEqual({
      unit: 'decl:src/a.spec.ts#Top',
      marker: undefined,
    });
    expect(t.classAt('src/a.spec.ts', text.indexOf('y = 1'), pl)).toEqual({
      unit: 'fn:src/a.spec.ts#make',
      marker: `src/a.spec.ts:${make}`,
    });
    expect(
      t.classAt('src/a.spec.ts', text.indexOf('let count'), pl),
    ).toBeUndefined();
    expect(t.declarationAt('src/a.spec.ts', text.indexOf('x }'), pl)).toBe(
      'decl:src/x.ts#x',
    );
    expect(
      t.declarationAt('src/a.spec.ts', text.indexOf('count = 0'), pl),
    ).toBe('decl:src/a.spec.ts#count');
    expect(
      t.declarationAt('src/a.spec.ts', text.indexOf('fixed = 2'), pl),
    ).toBeUndefined();
    const local = text.indexOf('local = 0');
    expect(t.declarationAt('src/a.spec.ts', local, pl)).toBe(
      `src/a.spec.ts:${local}`,
    );
  });
});

describe('the environment key under the builder', () => {
  const input: EnvInput = {
    alibi: '0',
    format: 1,
    vitest: '5.1.0',
    vite: '8',
    node: '26',
    pipeline: 'vitest',
    config: { include: ['/w/p/a.spec.ts'], root: '/w', testNamePattern: 'x' },
    defines: '',
    pool: 'forks',
    isolate: true,
    configFile: undefined,
    configImports: [],
    globalSetup: [],
    extra: [],
  };
  const walked = { root: '/w', files: [], unreadable: [] };
  const builder = (
    options: Record<string, unknown>,
    fields: Record<string, string> = {},
  ) =>
    addonKey(
      { name: 'angular' },
      placedInput(
        {
          workspace: '/w',
          target: {
            options,
            build: {},
            tsConfig: undefined,
            files: ['/w/no/project.json'],
            fields,
          },
        } as unknown as Placed,
        '/w',
        undefined,
      ),
      true,
    );

  it('names the builder’s versions, options and files; spec lists, include, exclude and filter stay out', () => {
    const key = (b?: ReturnType<typeof builder>, config = input.config) =>
      envKey(
        {
          ...input,
          config,
          ...(b ? { addons: [b], pipeline: 'angular builder' } : {}),
        },
        walked,
        hasher(),
      );
    const one = key(builder({ splitting: false, include: ['a'], filter: 'x' }));
    expect(one.parts.map(([n]) => n)).toEqual(
      expect.arrayContaining([
        'addon angular: versions',
        'addon angular: option splitting',
        'addon angular: build',
        'addon angular file no/project.json',
      ]),
    );
    expect(one.parts.map(([n]) => n)).not.toEqual(
      expect.arrayContaining(['config.include']),
    );
    expect(
      key(builder({ splitting: false, include: ['b'], exclude: ['c'] }), {
        ...input.config,
        include: ['/w/p/b.spec.ts'],
      }).key,
    ).toBe(one.key);
    expect(key(builder({ splitting: true })).key).not.toBe(one.key);
    expect(key().parts.map(([n]) => n)).toEqual(
      expect.arrayContaining(['config.include']),
    );
    expect(key().parts.some(([n]) => n.startsWith('addon angular'))).toBe(
      false,
    );
  });

  it('a builder file with fields is keyed by them, in place of its bytes', () => {
    const part = (fields?: Record<string, string>) =>
      envKey(
        {
          ...input,
          pipeline: 'angular builder',
          addons: [builder({}, fields)],
        },
        walked,
        hasher(),
      ).parts.find(([n]) => n === 'addon angular file no/project.json')![1];
    expect(part()).toBe('absent');
    expect(part({ '/w/no/project.json': 'f'.repeat(64) })).toBe('f'.repeat(64));
    expect(part({ '/w/other.json': 'f'.repeat(64) })).toBe('absent');
  });
});

describe("the tool's own part of the key", () => {
  const folder = (files: Record<string, string>) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-tool-')));
    for (const [k, v] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, k)), { recursive: true });
      writeFileSync(join(dir, k), v);
    }
    return dir;
  };

  const SOURCE = {
    'plugin.ts': "import { run } from './run';\nexport const p = run;\n",
    'runner.ts': "export * from './model/check';\n",
    'run.ts':
      "import { c } from './model/check.js';\nexport const run = () => import('./later').then(() => c);\n",
    'later.ts': 'export const l = 1;\n',
    'model/check.ts': 'export const c = 1;\n',
    'model/check.spec.ts': "import { c } from './check';\n",
    'helper.ts': "import { c } from './model/check';\nexport const h = c;\n",
    'runner.spec.ts': "import { h } from './helper';\n",
    'other.test.ts': "import { h } from './helper';\n",
    'x.support.ts': "import { h } from './helper';\nexport const x = h;\n",
    'NOTES.md': '5',
    'plugin.js.map': '6',
    'table.json': '{}',
  };

  it('a source folder: the modules its entry modules reach by import, and every file that is no module, spec, test or support file, `.md` file or source map', () => {
    const dir = folder(SOURCE);
    expect(toolFiles(dir, CORE_ENTRIES)).toEqual(
      [
        'later.ts',
        'model/check.ts',
        'plugin.ts',
        'run.ts',
        'runner.ts',
        'table.json',
      ].map((f) => join(dir, f)),
    );
    const before = toolPart(dir, hasher(), CORE_ENTRIES);
    writeFileSync(join(dir, 'runner.spec.ts'), 'changed');
    writeFileSync(join(dir, 'NOTES.md'), 'changed');
    writeFileSync(join(dir, 'x.support.ts'), 'export const x = 2;\n');
    writeFileSync(join(dir, 'helper.ts'), 'export const h = 2;\n');
    expect(toolPart(dir, hasher(), CORE_ENTRIES)).toBe(before);
    writeFileSync(join(dir, 'later.ts'), 'export const l = 2;\n');
    expect(toolPart(dir, hasher(), CORE_ENTRIES)).not.toBe(before);
  });

  it('a source folder whose modules cannot all be followed: every module but spec, test and support files', () => {
    const all = [
      'helper.ts',
      'later.ts',
      'model/check.ts',
      'plugin.ts',
      'run.ts',
      'runner.ts',
      'table.json',
    ];
    const computed = folder({
      ...SOURCE,
      'run.ts':
        "const name = './later';\nexport const run = () => import(name);\n",
    });
    expect(toolFiles(computed, CORE_ENTRIES)).toEqual(
      all.map((f) => join(computed, f)),
    );
    const broken = folder({ ...SOURCE, 'run.ts': 'export const run = (;\n' });
    expect(toolFiles(broken, CORE_ENTRIES)).toEqual(
      all.map((f) => join(broken, f)),
    );
    const { 'plugin.ts': _, 'runner.ts': __, ...rest } = SOURCE;
    const none = folder(rest);
    expect(toolFiles(none, CORE_ENTRIES)).toEqual(
      all
        .filter((f) => f !== 'plugin.ts' && f !== 'runner.ts')
        .map((f) => join(none, f)),
    );
  });

  it('a built folder: every file, its maps too', () => {
    const dir = folder({
      'plugin.mjs': '1',
      'plugin.mjs.map': '2',
      'a.spec.mjs': '3',
    });
    expect(toolFiles(dir, CORE_ENTRIES)).toEqual(
      ['a.spec.mjs', 'plugin.mjs', 'plugin.mjs.map'].map((f) => join(dir, f)),
    );
  });

  it('under node_modules: the package by name and version, no file read', () => {
    const dir = folder({
      'node_modules/@mmstack/alibi/package.json': JSON.stringify({
        name: '@mmstack/alibi',
        version: '1.2.3',
      }),
      'node_modules/@mmstack/alibi/lib/plugin.mjs': '1',
    });
    const lib = join(dir, 'node_modules/@mmstack/alibi/lib');
    expect(toolFiles(lib, CORE_ENTRIES)).toBe('@mmstack/alibi@1.2.3');
    const before = toolPart(lib, hasher(), CORE_ENTRIES);
    writeFileSync(join(lib, 'plugin.mjs'), 'changed');
    expect(toolPart(lib, hasher(), CORE_ENTRIES)).toBe(before);
  });

  it('a run with nothing changed reads no file of it: the stat cache answers', () => {
    const dir = folder({ 'plugin.ts': '1', 'runner.ts': '2' });
    const later = () => Date.now() + 60_000;
    const first = hasher({}, later);
    toolPart(dir, first, CORE_ENTRIES);
    const again = hasher(first.cache(), later);
    toolPart(dir, again, CORE_ENTRIES);
    expect(again.reads()).toBe(0);
  });
});

const MODULES = resolve(import.meta.dirname, '../../../../node_modules');

type Files = Record<string, string>;

/** A real `node_modules` of links to the worktree's entries: the store lands in the project, not the worktree. */
function modules(dir: string) {
  mkdirSync(join(dir, 'node_modules'));
  for (const name of readdirSync(MODULES))
    if (!name.startsWith('.') || name === '.bin' || name === '.pnpm')
      symlinkSync(join(MODULES, name), join(dir, 'node_modules', name));
}

function project(dir: string, files: Files) {
  mkdirSync(dir, { recursive: true });
  modules(dir);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

async function vitest(
  dir: string,
  test: InlineConfig,
  plugins: Plugin[],
): Promise<TestRunResult> {
  const exitCode = process.exitCode;
  const v = await createVitest(
    { root: dir, config: false, reporters: [], watch: false },
    {
      plugins,
      cacheDir: join(dir, '.vite'),
      logLevel: 'silent',
      test: {
        include: ['**/*.spec.ts'],
        fsModuleCache: false,
        maxWorkers: 1,
        ...test,
      },
    },
  );
  try {
    return await v.runTestSpecifications(
      await v.globTestSpecifications(),
      true,
    );
  } finally {
    await v.close();
    process.exitCode = exitCode;
  }
}

const states = (r: TestRunResult) =>
  Object.fromEntries(
    r.testModules.flatMap((m) =>
      [...m.children.allTests()].map((t: TestCase) => [
        t.fullName,
        t.result().state,
      ]),
    ),
  );

// A spec bundle `@nx/angular:unit-test` built (splitting off) from `c.spec.ts` and `lib.ts` below, with its map.
const BUILT = {
  code: '// packages/two/src/lib/c.spec.ts\nimport { expect, it } from "vitest";\n\n// packages/two/src/lib/lib.ts\nfunction used() {\n  return 1;\n}\nvar other = () => 2;\n\n// packages/two/src/lib/c.spec.ts\nit("one", () => {\n  expect(used()).toBe(1);\n});\nit("two", () => {\n  expect(other()).toBe(2);\n});\n//# debugId=dc80dd2a-6256-534e-8464-9ac9e69da8f0\n//# sourceMappingURL=spec-lib-c.js.map\n',
  map: {
    version: 3,
    sources: ['c.spec.ts', 'lib.ts'],
    sourcesContent: [
      "import { expect, it } from 'vitest';\nimport { other, used } from './lib';\n\nit('one', () => {\n  expect(used()).toBe(1);\n});\nit('two', () => {\n  expect(other()).toBe(2);\n});\n",
      'export function used() {\n  return 1;\n}\nexport const other = () => 2;\n',
    ],
    mappings:
      ';AAAA,SAAS,QAAQ,UAAU;;;ACApB,SAAS,OAAO;AACrB,SAAO;AACT;AACO,IAAM,QAAQ,MAAM;;;ADA3B,GAAG,OAAO,MAAM;AACd,SAAO,KAAK,CAAC,EAAE,KAAK,CAAC;AACvB,CAAC;AACD,GAAG,OAAO,MAAM;AACd,SAAO,MAAM,CAAC,EAAE,KAAK,CAAC;AACxB,CAAC;',
    names: [],
  },
};

/** One run of the spec bundle of `BUILT` served as built code, with the originals handed in: what the spec's transform gave. */
async function servedBuilt(
  dir: string,
  transformCache = true,
): Promise<string> {
  const spec = join(dir, 'c.spec.ts');
  const plugin = alibi({ internalRecordOnly: true, addons: [] });
  const outputs: string[] = [];
  const t = () => plugin.tree()!;
  const result = await vitest(dir, {}, [
    {
      name: 'served-built',
      enforce: 'pre',
      load: (id) =>
        id === spec ? { code: BUILT.code, map: BUILT.map } : undefined,
    },
    plugin,
    {
      name: 'seen',
      enforce: 'pre',
      transform(code, id) {
        if (id === spec) outputs.push(code);
      },
    },
    {
      name: 'register',
      configureVitest({ project: p, vitest: v }) {
        const state = Session.existing(v)?.states.get(p.name);
        if (state === undefined) throw new Error('no state');
        state.platform = {
          ...state.platform,
          marks: builtMarks({
            root: state.root,
            outputs: state.project.config.root,
            keeper: transformCache
              ? keeper(state.session.store.addon('angular'))
              : undefined,
            originals: () => ({
              text: (path) =>
                t().p.files.has(path)
                  ? readFileSync(join(dir, path), 'utf8')
                  : undefined,
              fn: (key) => t().fnUnit.has(key) || t().suiteBody.has(key),
              shell: () => undefined,
              watchedKey: (path, name) => t().watchedKey(path, name),
              spec: (path) => t().p.specs.includes(path),
            }),
          }),
        };
      },
    },
  ]);
  expect(states(result)).toEqual({ one: 'passed', two: 'passed' });
  return outputs.at(-1) ?? '';
}

describe('alibi under a bundler', { timeout: 60_000 }, () => {
  it('keeps its marked output of built code in the store and reads it back; with transformCache off it neither reads nor writes one', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-plugin-')));
    const map = BUILT.map as BuiltMap & { sourcesContent: string[] };
    project(dir, {
      'c.spec.ts': map.sourcesContent[0]!,
      'lib.ts': map.sourcesContent[1]!,
    });
    const kept = join(storeDir(dir), 'addons', 'angular');
    const off = await servedBuilt(dir, false);
    expect(off).toContain('__alibi_h("lib.ts:');
    expect(existsSync(kept)).toBe(false);
    const made = await servedBuilt(dir);
    expect(made).toBe(off);
    const [file, ...more] = readdirSync(kept);
    expect(more).toEqual([]);
    const path = join(kept, file!);
    const stored = JSON.parse(readFileSync(path, 'utf8')) as { text: string };
    const held = JSON.parse(stored.text) as { code: string };
    expect(held.code).toBe(made);
    writeFileSync(
      path,
      JSON.stringify({
        ...stored,
        text: JSON.stringify({ ...held, code: `/* kept */${held.code}` }),
      }),
    );
    const bytes = readFileSync(path, 'utf8');
    expect(await servedBuilt(dir)).toBe(`/* kept */${made}`);
    expect(await servedBuilt(dir, false)).toBe(made);
    expect(readdirSync(kept)).toEqual([file]);
    expect(readFileSync(path, 'utf8')).toBe(bytes);
  });

  it('keys a built spec bundle by the original places through its map, once with its transform listed twice', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-plugin-')));
    const map = BUILT.map as BuiltMap & { sourcesContent: string[] };
    project(dir, {
      'c.spec.ts': map.sourcesContent[0]!,
      'lib.ts': map.sourcesContent[1]!,
    });
    const spec = join(dir, 'c.spec.ts');
    const plugin = alibi({ internalRecordOnly: true, addons: [] });
    const outputs: string[] = [];
    const served: Plugin = {
      name: 'served-built',
      enforce: 'pre',
      load: (id) =>
        id === spec ? { code: BUILT.code, map: BUILT.map } : undefined,
    };
    const again: Plugin = {
      name: 'alibi',
      enforce: 'pre',
      transform: plugin.transform,
    };
    const seen: Plugin = {
      name: 'seen',
      enforce: 'pre',
      transform(code, id) {
        if (id === spec) outputs.push(code);
      },
    };
    const register: Plugin = {
      name: 'register',
      configureVitest({ project: p, vitest: v }) {
        const state = Session.existing(v)?.states.get(p.name);
        if (state === undefined) throw new Error('no state');
        const t = () => plugin.tree()!;
        state.platform = {
          ...state.platform,
          marks: builtMarks({
            root: state.root,
            outputs: state.project.config.root,
            keeper: keeper(state.session.store.addon('angular')),
            originals: () => ({
              text: (path) =>
                t().p.files.has(path)
                  ? readFileSync(join(dir, path), 'utf8')
                  : undefined,
              fn: (key) => t().fnUnit.has(key) || t().suiteBody.has(key),
              shell: () => undefined,
              watchedKey: (path, name) => t().watchedKey(path, name),
              spec: (path) => t().p.specs.includes(path),
            }),
          }),
        };
      },
    };
    const result = await vitest(dir, {}, [
      served,
      plugin,
      again,
      seen,
      register,
    ]);
    expect(states(result)).toEqual({ one: 'passed', two: 'passed' });
    const lib = map.sourcesContent[1]!;
    const test = map.sourcesContent[0]!;
    const keys = [
      ...(outputs.at(-1) ?? '').matchAll(/__alibi_h\("([^"]+)"\)/g),
    ].map((m) => m[1]);
    expect(keys).toEqual([
      `lib.ts:${lib.indexOf('function used')}`,
      `lib.ts:${lib.indexOf('() => 2')}`,
      `c.spec.ts:${test.indexOf('() => {\n  expect(used')}`,
      `c.spec.ts:${test.indexOf('() => {\n  expect(other')}`,
    ]);
    const t = plugin.tree()!;
    expect(keys.every((k) => t.fnUnit.has(k!))).toBe(true);
    const windows = plugin.arrivals.flatMap((a) =>
      [...a.windows.values()].map((w) => w.fns),
    );
    expect(windows).toContainEqual(
      expect.arrayContaining([`lib.ts:${lib.indexOf('function used')}`]),
    );
    expect(windows).toContainEqual(
      expect.arrayContaining([`lib.ts:${lib.indexOf('() => 2')}`]),
    );
  });
});

const W = '/w';
const ROOT = '/w/p';
const bytes = (text: string) => new TextEncoder().encode(text);
const SPEC = 'src/m.spec.ts';
const AT = join(ROOT, SPEC);

describe('kept answers under the builder, when a folder beside them gained a file', () => {
  const PAIRS_B = ['./x', './y.js', './dir', '@w/q/new', 'pk', 'later'].map(
    (s) => [SPEC, s] as const,
  );
  const PATHS: TsPaths = {
    base: W,
    paths: { '@w/q': ['q/src/index.ts'], '@w/q/*': ['q/src/*'] },
  };
  const setup = () => {
    const files = new Set([
      AT,
      '/w/p/src/y.ts',
      '/w/p/src/dir/a.ts',
      '/w/q/src/index.ts',
      '/w/q/src/later.ts',
      '/w/node_modules/pk/i.js',
      '/w/node_modules/pk/package.json',
      '/w/node_modules/later/i.js',
      '/w/node_modules/later/package.json',
    ]);
    const disk: Disk = {
      isFile: (path) => files.has(path),
      isDir: (path) => [...files].some((f) => f.startsWith(`${path}/`)),
      text: (path) =>
        path.endsWith('package.json') && files.has(path)
          ? `{"name":"${path.split('/').at(-2)}","version":"1.0.0"}`
          : undefined,
      real: (path) => path,
    };
    const asks: string[] = [];
    const base: Pipeline = {
      ask: async (specifier) => {
        asks.push(specifier);
        const id = `/w/node_modules/${specifier}/i.js`;
        return files.has(id) ? { id } : null;
      },
      externalized: () => true,
      read: (path) =>
        files.has(path) ? bytes(disk.text(path) ?? path) : undefined,
      specifiers: () => [],
    };
    const decide = (paths: TsPaths, env: string, kept?: Kept, bare?: TsPaths) =>
      resolveAll({
        root: ROOT,
        workspace: W,
        env,
        files: [SPEC],
        pairs: PAIRS_B,
        pipeline: bundledPipeline(base, paths, disk),
        ...(kept === undefined ? {} : { kept, moved: true }),
        ...(bare === undefined
          ? {}
          : { stays: (s: string) => pathTargets(s, bare) === undefined }),
      });
    return { files, asks, decide };
  };
  const answered = (r: Resolution) =>
    Object.fromEntries(
      PAIRS_B.map(([, s]) => {
        const t = r.targets.get(`${SPEC}\n${s}`)!;
        return [s, t.k === 'file' ? t.path : t.k === 'package' ? t.key : t.k];
      }),
    );
  const appear = (files: Set<string>) => {
    for (const f of [
      '/w/p/src/x.ts',
      '/w/p/src/y.js',
      '/w/p/src/dir/index.ts',
      '/w/q/src/new.ts',
    ])
      files.add(f);
  };

  it('a relative import that was missing appears, `x.js` appears beside `x.ts`, a directory gains an index, a file appears where a `*` pattern points: each is answered again; a bare one no key matches is not asked again', async () => {
    const { files, asks, decide } = setup();
    const one = await decide(PATHS, 'e');
    expect(answered(one)).toEqual({
      './x': 'missing',
      './y.js': 'src/y.ts',
      './dir': 'missing',
      '@w/q/new': 'missing',
      pk: 'pk@1.0.0',
      later: 'later@1.0.0',
    });
    appear(files);
    asks.length = 0;
    const two = await decide(PATHS, 'e', one.kept, PATHS);
    expect(answered(two)).toEqual({
      './x': 'src/x.ts',
      './y.js': 'src/y.js',
      './dir': 'src/dir/index.ts',
      '@w/q/new': '../q/src/new.ts',
      pk: 'pk@1.0.0',
      later: 'later@1.0.0',
    });
    expect(asks).toEqual([]);
  });

  it('plain vitest, or no paths handed in: every answer is asked again, as before', async () => {
    const { files, asks, decide } = setup();
    const one = await decide(PATHS, 'e');
    appear(files);
    asks.length = 0;
    await decide(PATHS, 'e', one.kept);
    expect(asks.sort()).toEqual(['later', 'pk']);
  });

  it('a key of `paths` that starts to match a bare specifier: the tsconfig is in the environment key, and the answer is made again', async () => {
    const { asks, decide } = setup();
    const one = await decide(PATHS, 'e');
    const more: TsPaths = {
      base: W,
      paths: { ...PATHS.paths, later: ['q/src/later.ts'] },
    };
    asks.length = 0;
    const two = await decide(more, 'e2', one.kept, more);
    expect(answered(two)['later']).toBe('../q/src/later.ts');
    expect(asks.sort()).toEqual(['@w/q/new', 'pk']);
  });

  it('another environment key: a bare answer no key matches is asked again too', async () => {
    const { asks, decide } = setup();
    const one = await decide(PATHS, 'e');
    asks.length = 0;
    await decide(PATHS, 'e2', one.kept, PATHS);
    expect(asks.sort()).toEqual(['@w/q/new', 'later', 'pk']);
  });
});
