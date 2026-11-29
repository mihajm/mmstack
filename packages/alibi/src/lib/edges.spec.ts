import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Edges } from './addon';
import { knownGlobals } from './forms';
import { parse } from './parse';
import type { TestProject } from 'vitest/node';
import { projectTree, relativeOnly, summarized, type Summaries } from './run';
import { summarize, type FileSummary } from './summary';

const OPTIONS = { known: knownGlobals(true), runnerGlobals: true };

/** Names every `'file:<name>'` string of the text; `'file:?'` is a name it cannot read. */
const hook: Edges = {
  id: 'test files 1',
  names: (parsed) => {
    const found = [...parsed.text.matchAll(/'file:([^']*)'/g)].map(
      (m) => m[1]!,
    );
    if (found.length === 0) return undefined;
    const names = [...new Set(found.filter((n) => n !== '?'))];
    return { names, unreadable: found.includes('?') };
  },
  file: (_root, from, name) => ({
    path: name,
    hash: `${from}:${name}`,
    opaque: name.endsWith('.opaque'),
  }),
};

const summary = (text: string, named?: readonly Edges[]) =>
  summarize(parse('a.ts', text)!, { ...OPTIONS, ...(named ? { named } : {}) });

function folder(files: Record<string, string>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-edges-')));
  for (const [key, text] of Object.entries(files))
    writeFileSync(join(root, key), text);
  return root;
}

const kept = (): Summaries => {
  const map = new Map<string, FileSummary>();
  return {
    get: (hash) => map.get(hash),
    keep: (hash, s) => void map.set(hash, s),
  };
};

describe('the files a module names, through an edges hook', () => {
  it('a summary made with a hook names the files, each once, in file order', () => {
    expect(
      summary(
        "export const t = ['file:b.html', 'file:a.css', 'file:b.html'];",
        [hook],
      ).named,
    ).toEqual({
      'test files 1': { names: ['b.html', 'a.css'], unreadable: false },
    });
    expect(summary("export const t = ['file:?'];", [hook]).named).toEqual({
      'test files 1': { names: [], unreadable: true },
    });
    expect(summary('export const t = 1;', [hook]).named).toBeUndefined();
  });

  it('a summary made without a hook names none', () => {
    expect(summary("export const t = 'file:b.html';").named).toBeUndefined();
  });

  it('a summary kept by a run with no hook is not handed to a run with a hook', () => {
    const root = folder({ 'a.ts': "export const t = 'file:b.html';\n" });
    const summaries = kept();
    const plain = summarized(
      { globals: true, edges: [] },
      root,
      summaries,
      'v',
    );
    const a = plain.project.files.get('a.ts') as FileSummary;
    expect(a.named).toBeUndefined();
    const hooked = summarized(
      { globals: true, edges: [hook] },
      root,
      summaries,
      'v',
    );
    const b = hooked.project.files.get('a.ts') as FileSummary;
    expect(b.named).toEqual({
      'test files 1': { names: ['b.html'], unreadable: false },
    });
  });
});

/** A project vitest loads from source: `a.spec.ts` loads `c.ts`, whose text is given. */
function plain(c: string, hooks: readonly Edges[]) {
  const root = folder({
    'a.spec.ts': "import { c } from './c';\nit('t', () => c);\n",
    'c.ts': `export const c = ${c};\n`,
  });
  const p = {
    config: { root, globals: true, setupFiles: [] },
    matchesTestGlob: (path: string) => path.endsWith('.spec.ts'),
  } as unknown as TestProject;
  return projectTree(p, relativeOnly, undefined, 'v', hooks);
}

describe('the named files of a project vitest loads from source', () => {
  it('with a hook, a module that names a file reaches it', () => {
    const t = plain("'file:c.html'", [hook]);
    expect(t.p.facts.named).toBe(true);
    expect(t.p.named?.get('c.ts\ntest files 1\nc.html')).toEqual({
      path: 'c.html',
      hash: 'c.ts:c.html',
      opaque: false,
    });
    expect([...t.reaches(['a.spec.ts'])]).toContain('c.html');
    expect(t.alwaysFile('a.spec.ts')).toBe(false);
  });

  it('with a hook, an unreadable name or an opaque file makes the module run whole', () => {
    expect(plain("'file:?'", [hook]).alwaysFile('a.spec.ts')).toBe(true);
    expect(plain("'file:c.opaque'", [hook]).alwaysFile('a.spec.ts')).toBe(true);
  });

  it('with no hook, the project has no map and names nothing', () => {
    for (const c of ["'file:c.html'", "'file:?'", "'file:c.opaque'"]) {
      const t = plain(c, []);
      expect(t.p.named).toBeUndefined();
      expect(t.p.facts.named).toBe(false);
      expect([...t.reaches(['a.spec.ts'])]).not.toContain('c.html');
      expect(t.alwaysFile('a.spec.ts')).toBe(false);
    }
  });
});

/** A hook that names every `'<tag>:<name>'` string (`'<tag>:?'` it cannot read) and records each file it is asked for. */
function recording(tag: string, id = `${tag} files 1`) {
  const asked: string[] = [];
  const hook: Edges = {
    id,
    names: (parsed) => {
      const found = [
        ...parsed.text.matchAll(new RegExp(`'${tag}:([^']*)'`, 'g')),
      ].map((m) => m[1]!);
      if (found.length === 0) return undefined;
      return {
        names: [...new Set(found.filter((n) => n !== '?'))],
        unreadable: found.includes('?'),
      };
    },
    file: (_root, from, name) => {
      asked.push(`${from} ${name}`);
      return { path: `${tag}/${name}`, hash: `${tag}:${name}`, opaque: false };
    },
  };
  return { hook, asked };
}

describe('several hooks on a project vitest loads from source', () => {
  it('a summary keeps the names of each hook by its id, the ids sorted; of two hooks with one id the first is asked', () => {
    const x = recording('x');
    const y = recording('y');
    const named = summary("export const t = ['y:b.txt', 'x:a.html'];", [
      y.hook,
      x.hook,
    ]).named;
    expect(named).toEqual({
      'x files 1': { names: ['a.html'], unreadable: false },
      'y files 1': { names: ['b.txt'], unreadable: false },
    });
    expect(Object.keys(named!)).toEqual(['x files 1', 'y files 1']);
    const twin = recording('y', 'x files 1');
    expect(
      summary("export const t = ['y:b.txt', 'x:a.html'];", [x.hook, twin.hook])
        .named,
    ).toEqual({ 'x files 1': { names: ['a.html'], unreadable: false } });
  });

  it('each hook is asked only for the names it gave, and the module reaches the files of both', () => {
    const x = recording('x');
    const y = recording('y');
    const t = plain("['x:c.html', 'y:c.txt']", [x.hook, y.hook]);
    expect(x.asked).toEqual(['c.ts c.html']);
    expect(y.asked).toEqual(['c.ts c.txt']);
    const reached = [...t.reaches(['a.spec.ts'])];
    expect(reached).toContain('x/c.html');
    expect(reached).toContain('y/c.txt');
    expect(t.alwaysFile('a.spec.ts')).toBe(false);
  });

  it('one name given by both hooks is answered by each, and both files are reached', () => {
    const x = recording('x');
    const y = recording('y');
    const t = plain("['x:c.html', 'y:c.html']", [x.hook, y.hook]);
    expect(x.asked).toEqual(['c.ts c.html']);
    expect(y.asked).toEqual(['c.ts c.html']);
    expect(t.p.named?.get('c.ts\nx files 1\nc.html')?.path).toBe('x/c.html');
    expect(t.p.named?.get('c.ts\ny files 1\nc.html')?.path).toBe('y/c.html');
    const reached = [...t.reaches(['a.spec.ts'])];
    expect(reached).toContain('x/c.html');
    expect(reached).toContain('y/c.html');
  });

  it('an unreadable answer of either hook makes the module run whole', () => {
    const whole = (c: string) =>
      plain(c, [recording('x').hook, recording('y').hook]).alwaysFile(
        'a.spec.ts',
      );
    expect(whole("['x:?', 'y:c.txt']")).toBe(true);
    expect(whole("['x:c.html', 'y:?']")).toBe(true);
    expect(whole("['x:c.html', 'y:c.txt']")).toBe(false);
  });

  it('with one hook, the load text of a module that names files is as it was', () => {
    const t = plain("['file:c.html', 'file:c.css']", [hook]);
    expect(t.all().get('statements:c.ts')).toBe(
      'resources: [["c.html","c.ts:c.html"],["c.css","c.ts:c.css"]]',
    );
    expect(t.loadProgram(['a.spec.ts']).text).toBe(
      [
        '["environment","a.spec.ts","{\\"env\\":null,\\"options\\":null,\\"tags\\":[]}"]',
        '["statement","c.ts","resources: [[\\"c.html\\",\\"c.ts:c.html\\"],[\\"c.css\\",\\"c.ts:c.css\\"]]"]',
      ].join('\n'),
    );
  });
});
