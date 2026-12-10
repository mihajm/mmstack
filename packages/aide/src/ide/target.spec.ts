// Target roots: known roots, precedence (tool > AIDE_IDE_ROOT > first edit), the once-per-root
// notice, and caches of two roots never mixing.
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { IdeConfig } from './config.ts';
import { isEmpty, report, takeBaselines } from './ops.ts';
import { ancestors } from './proc.ts';
import {
  ENV_ROOT,
  knownRoots,
  place,
  rootOf,
  sessionMeta,
  sessionTarget,
  setTarget,
  writePending,
} from './target.ts';
import { addWorktree, copyFixture, fixtureConfig, strays } from './testing.ts';

let work: string;
let main: string;
let wt: string;
let config: IdeConfig;
const env = process.env as Record<string, string | undefined>;

beforeAll(() => {
  work = copyFixture();
  config = fixtureConfig(work);
  main = config.root;
  wt = addWorktree(work);
});
afterEach(() => {
  delete env[ENV_ROOT];
});
afterAll(() => {
  expect(strays(work)).toEqual([]);
  rmSync(work, { recursive: true, force: true });
});

const kind = (session: string, file: string, notify = true) => {
  const p = place(config, session, file, notify);
  return p.kind === 'target'
    ? `target ${p.config.root}`
    : p.kind === 'outside'
      ? `outside ${p.first}`
      : 'ignore';
};

describe('roots', () => {
  it('knows the main checkout and the worktree, and picks the deepest root of a file', () => {
    expect(knownRoots(config)).toEqual([main, wt]);
    expect(rootOf([main, wt], join(wt, 'one/src/count.ts'))).toBe(wt);
    expect(rootOf([main, wt], join(main, 'one/src/count.ts'))).toBe(main);
    expect(rootOf([main, wt], join(work, 'elsewhere.ts'))).toBeUndefined();
  });
});

describe('target', () => {
  it('by first edit: the worktree becomes the target; the main checkout is then outside, once', () => {
    expect(kind('e1', join(wt, 'one/src/count.ts'))).toBe(`target ${wt}`);
    expect(kind('e1', join(main, 'one/src/count.ts'))).toBe('outside true');
    expect(kind('e1', join(main, 'two/src/use.ts'))).toBe('outside false');
    expect(kind('e1', join(main, 'README.md'))).toBe('ignore');
  });

  it('by AIDE_IDE_ROOT, over the first edit', () => {
    env[ENV_ROOT] = wt;
    expect(kind('v1', join(main, 'one/src/count.ts'))).toBe('outside true');
    expect(kind('v1', join(wt, 'one/src/count.ts'))).toBe(`target ${wt}`);
  });

  it('by the tool, over AIDE_IDE_ROOT; switching keeps nothing else', () => {
    env[ENV_ROOT] = wt;
    setTarget(config, sessionMeta(config, 't1'), main, 'tool');
    expect(kind('t1', join(main, 'one/src/count.ts'))).toBe(`target ${main}`);
    expect(sessionTarget(config, sessionMeta(config, 't1'))).toBe(main);
  });

  it('by the tool before the session was recorded (pending for the Claude Code process)', () => {
    const [parent = 0] = ancestors(process.pid);
    writePending(config.cacheDir, parent, wt);
    expect(sessionMeta(config, 'p1').target).toBe(wt);
    expect(kind('p1', join(main, 'one/src/count.ts'))).toBe('outside true');
    rmSync(join(config.cacheDir, 'targets'), { recursive: true, force: true });
  });
});

describe('caches per root', () => {
  it('a break in one root leaves the other root delta empty', async () => {
    const at = (root: string) => {
      const p = place(
        config,
        `c-${root === wt ? 'wt' : 'main'}`,
        join(root, 'one/src/count.ts'),
        true,
      );
      if (p.kind !== 'target') throw new Error(p.kind);
      return p.config;
    };
    const cw = at(wt);
    const cm = at(main);
    expect(cw.projects[0]?.id).not.toBe(cm.projects[0]?.id);
    await takeBaselines(cw, 'c-wt', [join(wt, 'one/src/count.ts')], {});
    await takeBaselines(cm, 'c-main', [join(main, 'one/src/count.ts')], {});
    writeFileSync(
      join(wt, 'one/src/count.ts'),
      'export const makeCount = (n: number): string => `${n}`;\n',
    );
    const broken = await report(cw, 'c-wt', [join(wt, 'one/src/count.ts')], {
      markMissing: true,
    });
    expect(isEmpty(broken)).toBe(false);
    const clean = await report(cm, 'c-main', [join(main, 'one/src/count.ts')], {
      markMissing: true,
    });
    expect(isEmpty(clean)).toBe(true);
    writeFileSync(
      join(wt, 'one/src/count.ts'),
      'export const makeCount = (n: number): number => n + 1;\n',
    );
  });
});
