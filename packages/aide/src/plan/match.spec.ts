// Plan names, branch names and footprint globs.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  checkBranch,
  checkName,
  checkRev,
  footprint,
  globRegex,
} from './match.ts';

describe('checkName', () => {
  it('accepts plain names', () => {
    for (const n of ['datatable', 'stories-v1', 'a.b_c', '0day'])
      expect(checkName(n)).toBe(n);
  });
  it('refuses slashes, spaces and ".." with a clear message', () => {
    expect(() => checkName('a/b')).toThrow(/contains a slash/);
    expect(() => checkName('a b')).toThrow(/contains a space/);
    expect(() => checkName('a..b')).toThrow(/contains "\.\."/);
    expect(() => checkName('..')).toThrow(/contains "\.\."/);
    expect(() => checkName('')).toThrow(/needs a name/);
    expect(() => checkName('-x')).toThrow(/must start with a letter or digit/);
    expect(() => checkName('x.lock')).toThrow(/must start/);
    expect(() => checkName('x~1')).toThrow(/must start/);
  });
  it('anything it accepts is one safe ref segment', () => {
    fc.assert(
      fc.property(fc.string(), (s) => {
        let ok = true;
        try {
          checkName(s);
        } catch {
          ok = false;
        }
        if (ok) expect(s).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
        if (ok) expect(s.includes('..') || s.includes('/')).toBe(false);
      }),
    );
  });
});

describe('checkBranch and checkRev', () => {
  it('accepts usual branches and refuses option-like or malformed ones', () => {
    expect(checkBranch('STUDIO-10345')).toBe('STUDIO-10345');
    expect(checkBranch('feature/x.y')).toBe('feature/x.y');
    for (const b of ['-f', 'a..b', 'a/', 'a//b', 'a/.b', 'a b', 'x.lock']) {
      expect(() => checkBranch(b)).toThrow(/not a usable branch/);
    }
    expect(checkRev('HEAD~2', 'commit')).toBe('HEAD~2');
    expect(() => checkRev('--output=x', 'commit')).toThrow(
      /not a usable commit/,
    );
    expect(() => checkRev('', 'commit')).toThrow(/not a usable commit/);
  });
});

const m = (patterns: string[], file: string) => footprint(patterns)(file);

describe('footprint globs', () => {
  it('a plain path matches itself and everything under it', () => {
    expect(m(['libs/table'], 'libs/table/a.ts')).toBe(true);
    expect(m(['libs/table'], 'libs/table')).toBe(true);
    expect(m(['libs/table'], 'libs/tables/a.ts')).toBe(false);
    expect(m(['libs/table/'], 'libs/table/x/y.ts')).toBe(true);
  });
  it('"**" crosses folders, "*" and "?" do not', () => {
    expect(m(['libs/table/**'], 'libs/table/x/y/z.ts')).toBe(true);
    expect(m(['libs/table/**'], 'libs/table2/z.ts')).toBe(false);
    expect(m(['**/*.spec.ts'], 'a/b/c.spec.ts')).toBe(true);
    expect(m(['**/*.spec.ts'], 'c.spec.ts')).toBe(true);
    expect(m(['libs/*/src'], 'libs/ui/src/a.ts')).toBe(true);
    expect(m(['libs/*.ts'], 'libs/a/b.ts')).toBe(false);
    expect(m(['libs/?.ts'], 'libs/a.ts')).toBe(true);
    expect(m(['libs/?.ts'], 'libs/ab.ts')).toBe(false);
    expect(m(['a/**/b.ts'], 'a/b.ts')).toBe(true);
    expect(m(['a/**/b.ts'], 'a/x/y/b.ts')).toBe(true);
  });
  it('classes and literal regex characters', () => {
    expect(m(['src/[ab].ts'], 'src/a.ts')).toBe(true);
    expect(m(['src/[!ab].ts'], 'src/a.ts')).toBe(false);
    expect(m(['src/[!ab].ts'], 'src/c.ts')).toBe(true);
    expect(m(['a+b(c).ts'], 'a+b(c).ts')).toBe(true);
    expect(m(['a.ts'], 'aXts')).toBe(false);
  });
  it('an empty footprint matches nothing', () => {
    expect(m([], 'a.ts')).toBe(false);
    expect(m([''], 'a.ts')).toBe(false);
  });
  it('a literal path always matches itself', () => {
    const seg = fc
      .stringMatching(/^[a-z0-9._+()-]{1,8}$/)
      .filter((s) => s !== '.' && s !== '..');
    fc.assert(
      fc.property(fc.array(seg, { minLength: 1, maxLength: 4 }), (parts) => {
        const p = parts.join('/');
        expect(globRegex(p).test(p)).toBe(true);
        expect(globRegex(`${p}/**`).test(`${p}/x`)).toBe(true);
      }),
    );
  });
});
