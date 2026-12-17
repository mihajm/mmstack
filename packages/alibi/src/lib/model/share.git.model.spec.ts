/**
 * The model states git's union merge as an envelope instead of reimplementing it. This checks real
 * `git merge-file --union` against that envelope, on files in the writer's form: sorted, one fact per line,
 * a final newline. It is what carries P1 (no merge of two stores conflicts).
 */
import fc from 'fast-check';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { unionMerge, type Store } from './share';

const SEEDS = Number(process.env['ALIBI_SEEDS'] ?? 300);
const dir = mkdtempSync(join(tmpdir(), 'alibi-union-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const ALPHABET = Array.from(
  { length: 14 },
  (_, i) => `res|t${i % 3}|a=${i % 5}|${i % 2 ? 'pass' : 'fail'}`,
);
const lineSet = fc.subarray(ALPHABET);

const text = (s: Iterable<string>) => {
  const body = [...s].sort().join('\n');
  return body.length > 0 ? `${body}\n` : body;
};

function gitUnion(
  base: string,
  x: string,
  y: string,
): { out: string; code: number } {
  writeFileSync(join(dir, 'base'), base);
  writeFileSync(join(dir, 'x'), x);
  writeFileSync(join(dir, 'y'), y);
  try {
    const out = execFileSync(
      'git',
      ['merge-file', '-p', '--union', 'x', 'base', 'y'],
      {
        cwd: dir,
        encoding: 'utf8',
      },
    );
    return { out, code: 0 };
  } catch (e) {
    const err = e as { status: number; stdout: string };
    return { out: err.stdout, code: err.status };
  }
}

const outLines = (s: string) => s.split('\n').filter((l) => l.length > 0);

/** The envelope's bounds, the model's `unionMerge` read as a relation: what must be in, what may be. */
/**
 * The envelope's bounds. `sorted`: the three files are in the writer's form, so a side equal to the base as a set
 * is equal as bytes, and git then takes the other side whole.
 */
function envelope(base: Store, x: Store, y: Store, sorted = false) {
  const same = (a: Store, b: Store) =>
    a.size === b.size && [...a].every((l) => b.has(l));
  if (sorted && same(x, base)) return { must: y, may: y };
  if (sorted && same(y, base)) return { must: x, may: x };
  const may = new Set([...x, ...y]);
  const must = new Set(
    [...may].filter((l) => !base.has(l) || (x.has(l) && y.has(l))),
  );
  return { must, may };
}

describe("git's union merge stays inside the model's envelope", () => {
  it('on files in the writer form: no conflict, every line whole, the bounds hold', () => {
    fc.assert(
      fc.property(lineSet, lineSet, lineSet, (b, xs, ys) => {
        const base = new Set(b);
        const x = new Set(xs);
        const y = new Set(ys);
        const r = gitUnion(text(base), text(x), text(y));
        expect(r.code).toBe(0);
        const got = outLines(r.out);
        expect(got.every((l) => ALPHABET.includes(l))).toBe(true);
        const env = envelope(base, x, y, true);
        for (const l of env.must) expect(got).toContain(l);
        for (const l of got) expect(env.may.has(l)).toBe(true);
      }),
      { numRuns: SEEDS },
    );
  });

  it('the envelope is the one the model merges by: every pick of `unionMerge` lies in it', () => {
    fc.assert(
      fc.property(lineSet, lineSet, lineSet, fc.nat(), (b, xs, ys, choice) => {
        const base = new Set(b);
        const x = new Set(xs);
        const y = new Set(ys);
        const env = envelope(base, x, y);
        const m = unionMerge(base, x, y, choice);
        for (const l of env.must) expect(m.has(l)).toBe(true);
        for (const l of m) expect(env.may.has(l)).toBe(true);
      }),
      { numRuns: SEEDS },
    );
  });

  it('a criss-cross: git merges the two bases into one first, and the result lies in the envelope against it', () => {
    const repo = mkdtempSync(join(tmpdir(), 'alibi-crisscross-'));
    const git = (...args: string[]) =>
      execFileSync(
        'git',
        ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args],
        {
          cwd: repo,
          encoding: 'utf8',
        },
      ).trim();
    const put = (lines: string[]) =>
      writeFileSync(join(repo, 'f'), text(lines));
    try {
      git('init', '-q', '-b', 'main');
      writeFileSync(join(repo, '.gitattributes'), 'f merge=union\n');
      put(['A']);
      git('add', '.');
      git('commit', '-qm', 'root');
      git('checkout', '-qb', 'x');
      put(['A', 'L1']);
      git('commit', '-qam', 'x1');
      const x1 = git('rev-parse', 'HEAD');
      git('checkout', '-q', 'main');
      git('checkout', '-qb', 'y');
      put(['A', 'L2', 'L3']);
      git('commit', '-qam', 'y1');
      const y1 = git('rev-parse', 'HEAD');
      git('merge', '-q', x1, '-m', 'y takes x1');
      git('checkout', '-q', 'x');
      git('merge', '-q', y1, '-m', 'x takes y1');
      put(['A']);
      git('commit', '-qam', 'x keeps only A');
      expect(git('merge-base', '--all', 'x', 'y').split('\n').length).toBe(2);
      git('checkout', '-q', 'y');
      git('merge', '-q', 'x', '-m', 'criss-cross');
      const got = new Set(outLines(readFileSync(join(repo, 'f'), 'utf8')));
      const root = new Set(['A']);
      const virtual = unionMerge(
        root,
        new Set(['A', 'L1']),
        new Set(['A', 'L2', 'L3']),
        0,
      );
      const y = new Set(['A', 'L1', 'L2', 'L3']);
      const env = envelope(virtual, y, new Set(['A']));
      for (const l of env.must) expect(got.has(l)).toBe(true);
      for (const l of got) expect(env.may.has(l)).toBe(true);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
