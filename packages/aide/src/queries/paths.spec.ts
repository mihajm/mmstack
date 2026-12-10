import { describe, expect, it } from 'vitest';
import { parseConfig, resolveRoot } from './config.ts';
import {
  dirPredicate,
  excluder,
  globToRegExp,
  ownPredicate,
  partNamer,
  relativeTo,
} from './paths.ts';

const FIXTURES = `${import.meta.dirname}/fixtures`;

describe('globs', () => {
  it('matches folders, segments and characters', () => {
    expect(globToRegExp('libs/**').test('libs/a/b.ts')).toBe(true);
    expect(globToRegExp('libs/**/x.ts').test('libs/x.ts')).toBe(true);
    expect(globToRegExp('libs/*/x.ts').test('libs/a/b/x.ts')).toBe(false);
    expect(globToRegExp('src/?.ts').test('src/a.ts')).toBe(true);
    expect(globToRegExp('libs/[!b]*').test('libs/core/a.ts')).toBe(true);
    expect(globToRegExp('libs/[!b]*').test('libs/builders/a.ts')).toBe(false);
    expect(globToRegExp('vendor').test('vendor/x/y.ts')).toBe(true);
  });

  it('applies exclude rules in order, with ! taking a path back in', () => {
    const ex = excluder(['libs/**', '!libs/builders/**']);
    expect(ex('libs/renderer/a.ts')).toBe(true);
    expect(ex('libs/builders/app/a.ts')).toBe(false);
    expect(ex('apps/a.ts')).toBe(false);
  });
});

describe('own source', () => {
  const own = ownPredicate({
    root: '/r/p',
    outDirs: ['out'],
    exclude: ['vendor/**'],
  });

  it('keeps files under the root, case-insensitively on the root', () => {
    expect(own('/r/p/src/a.ts')).toBe(true);
    expect(own('/R/P/src/a.ts')).toBe(true);
    expect(own('/r/other/a.ts')).toBe(false);
    expect(own('/r/pq/a.ts')).toBe(false);
  });

  it('always drops dependencies, build output and worktrees', () => {
    expect(own('/r/p/node_modules/x/index.d.ts')).toBe(false);
    expect(own('/r/p/libs/a/node_modules/x.ts')).toBe(false);
    expect(own('/r/p/dist/a.ts')).toBe(false);
    expect(own('/r/p/out/a.ts')).toBe(false);
    expect(own('/r/p/.claude/worktrees/wt/src/a.ts')).toBe(false);
    expect(own('/r/p/sub/.claude/worktrees/wt/a.ts')).toBe(false);
    expect(own('/r/p/vendor/a.ts')).toBe(false);
  });

  it('gives paths relative to the root', () => {
    expect(relativeTo('/r/p', '/R/p/src/A.ts')).toBe('src/A.ts');
    expect(relativeTo('/r/p', '/r/q/a.ts')).toBeUndefined();
  });
});

describe('parts', () => {
  it('names a part by library and first folder under its source root', () => {
    const part = partNamer(`${FIXTURES}/alpha`, 'alpha');
    expect(part('src/shapes/circle.ts')).toBe('alpha:shapes');
    expect(part('src/index.ts')).toBe('alpha:(entry)');
    expect(part('packages/kit/src/lib/widgets/w.ts')).toBe(
      'packages/kit:widgets',
    );
    expect(part('packages/kit/src/lib/w.ts')).toBe('packages/kit:(entry)');
  });
});

describe('config', () => {
  it('resolves relative roots against the working folder and tsconfigs against the root', () => {
    const [p] = parseConfig(
      JSON.stringify({
        projects: [{ name: 'a', root: '.', tsconfig: 'tsconfig.json' }],
      }),
      '/work/tree',
    );
    expect(p).toEqual({
      name: 'a',
      root: '/work/tree',
      tsconfigs: ['/work/tree/tsconfig.json'],
      exclude: [],
    });
    expect(resolveRoot('../x/', '/work/tree')).toBe('/work/x');
    expect(resolveRoot('/abs', '/work')).toBe('/abs');
  });

  it('rejects a malformed list', () => {
    expect(() => parseConfig('{"projects":[]}', '/')).toThrow(/non-empty/);
    expect(() =>
      parseConfig('{"projects":[{"name":"a","root":"."}]}', '/'),
    ).toThrow(/tsconfig/);
    const twice = {
      projects: [1, 2].map(() => ({ name: 'a', root: '.', tsconfig: 't' })),
    };
    expect(() => parseConfig(JSON.stringify(twice), '/')).toThrow(/twice/);
  });
});

describe('folders the freshness check watches', () => {
  const keep = dirPredicate({
    root: '/r',
    outDirs: ['out'],
    exclude: ['libs/**', '!libs/builders/**', 'vendor/**'],
  });

  it('keeps the root, plain folders and folders a ! rule takes back in', () => {
    expect(keep('/r')).toBe(true);
    expect(keep('/r/src/a')).toBe(true);
    expect(keep('/r/.cache')).toBe(true);
    expect(keep('/r/libs')).toBe(true);
    expect(keep('/r/libs/builders')).toBe(true);
    expect(keep('/r/libs/builders/app/src')).toBe(true);
  });

  it('prunes dependencies, build output, .git, worktrees and excluded folders', () => {
    expect(keep('/r/node_modules')).toBe(false);
    expect(keep('/r/src/node_modules/x')).toBe(false);
    expect(keep('/r/dist')).toBe(false);
    expect(keep('/r/out')).toBe(false);
    expect(keep('/r/.git')).toBe(false);
    expect(keep('/r/.claude/worktrees/wt')).toBe(false);
    expect(keep('/r/libs/renderer')).toBe(false);
    expect(keep('/r/vendor/x')).toBe(false);
    expect(keep('/elsewhere')).toBe(false);
  });
});
