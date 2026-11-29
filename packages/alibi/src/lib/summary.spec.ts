import { readFileSync } from 'node:fs';
import { knownGlobals } from './forms';
import { parse } from './parse';
import { specifiers, summarize, type FileSummary } from './summary';
import { SOURCE_FACTS, tree, type Project } from './tree';

const OPTIONS = { known: knownGlobals(true), runnerGlobals: true };

function summary(text: string, path = 'a.ts'): FileSummary {
  const parsed = parse(path, text);
  if (parsed === undefined) throw new Error(`does not parse: ${text}`);
  return summarize(parsed, OPTIONS);
}

const FILES: Record<string, string> = {
  'a.spec.ts': [
    '// alibi-always-run',
    "import { describe, it, vi } from 'vitest';",
    "import * as ns from './b';",
    "import d, { x as y } from './b';",
    "vi.mock('./c');",
    "const n = 'name';",
    "describe('s', (p = () => 1) => {",
    '  const local = ns.x;',
    "  it(n, () => [local, y, d, import('./c')]);",
    "  describe('inner', () => it('t', async ({ task }) => task));",
    '});',
    "it.each([1, 2])('row %i', (v) => v);",
  ].join('\n'),
  'b.ts': [
    "export * from './c';",
    "export * as space from './c';",
    "export { z as w } from './c';",
    'export const x = 1;',
    'export default class K { static s = 1; m() {} get g() { return 1; } }',
    'const { a, b } = { a: 1, b: 2 };',
    'export { a, b as bb };',
    'enum E { A }',
    'export function f(q = () => E) { return () => q; }',
  ].join('\n'),
  'c.ts': "export const z = 'z';\nif (z) { var v = 1; }\nexport { v };",
};

function project(
  summaries: (path: string, s: FileSummary) => FileSummary,
): Project {
  const p: Project = {
    files: new Map(),
    resolve: new Map(),
    specs: ['a.spec.ts'],
    setup: [],
    facts: SOURCE_FACTS,
  };
  for (const [path, text] of Object.entries(FILES))
    p.files.set(path, summaries(path, summary(text, path)));
  for (const from of Object.keys(FILES))
    for (const spec of ['./b', './c'])
      p.resolve.set(`${from}\n${spec}`, {
        k: 'file',
        path: `${spec.slice(2)}.ts`,
      });
  p.resolve.set('a.spec.ts\nvitest', {
    k: 'package',
    name: 'vitest',
    key: '5.1.0',
    inlined: false,
  });
  return p;
}

const everything = (p: Project) => {
  const t = tree(p);
  return JSON.stringify({
    units: [...t.units.values()],
    all: [...t.all()],
    load: t.loadProgram(['a.spec.ts']),
    sequence: t.sequenceOf('a.spec.ts'),
    reflected: t.reflected('a.spec.ts'),
    fnUnit: [...t.fnUnit],
    regTest: [...t.regTest],
    suiteLocal: [...t.suiteLocal],
    suiteBody: [...t.suiteBody],
    always: [...t.always],
    exports: t.exportNames('b.ts'),
    closure: [...t.closure(t.registered('a.spec.ts'), ['b.ts'], ['a.spec.ts'])],
  });
};

describe('summarize', () => {
  it('is plain data: a JSON round trip of every summary builds the same tree', () => {
    const once = everything(project((_, s) => s));
    const again = everything(
      project((_, s) => JSON.parse(JSON.stringify(s)) as FileSummary),
    );
    expect(again).toBe(once);
    expect(once).toContain('fn:a.spec.ts#');
  });

  it('carries no path: the same bytes at another path give the same summary', () => {
    const text = FILES['b.ts'] ?? '';
    expect(JSON.stringify(summary(text, 'x/y.ts'))).toBe(
      JSON.stringify(summary(text, 'b.ts')),
    );
  });

  it('gives the same summary twice', () => {
    const text = FILES['a.spec.ts'] ?? '';
    expect(JSON.stringify(summary(text, 'a.spec.ts'))).toBe(
      JSON.stringify(summary(text, 'a.spec.ts')),
    );
  });

  it('lists what loads, what is exported, what mocks, and the mark', () => {
    const a = summary(FILES['a.spec.ts'] ?? '', 'a.spec.ts');
    expect(a.loads).toEqual(['vitest', './b', './b']);
    expect(a.mocks).toEqual(['./c']);
    expect(a.redirects).toEqual(['./c']);
    expect(a.lateMock).toBe(false);
    expect(a.unreadableMock).toBe(false);
    const late = summary(
      "import { vi } from 'vitest';\nvi.mock('./x', () => ({}));\nvi.doMock('./y');",
      'l.spec.ts',
    );
    expect([late.mocks, late.redirects, late.lateMock]).toEqual([
      ['./x', './y'],
      [],
      true,
    ]);
    expect(a.fileMark).toBe(true);
    expect(a.marked).toBe(true);
    const b = summary(FILES['b.ts'] ?? '', 'b.ts');
    expect(
      b.exports.map((e) => (e.k === 'star' ? `*${e.from}` : e.name)),
    ).toEqual(['*./c', 'space', 'w', 'x', 'default', 'a', 'bb', 'f']);
    expect(b.items.map((i) => i.t)).toEqual([
      'exportAll',
      'reexportNs',
      'reexport',
      'decl',
      'class',
      'decl',
      'decl',
      'func',
    ]);
    expect(b.consts.map((c) => [c.name, c.verdict])).toEqual([['x', []]]);
    expect(b.classes).toEqual([
      { name: 'K', assigned: false, decorated: false },
    ]);
    expect(summary('module.exports = 1;', 'c.js').commonJs).toBe(true);
  });

  it('leaves every cross-file question as an atom', () => {
    const s = summary("import { b } from './b';\nexport const a = b + 1;");
    const decl = s.items.find((i) => i.t === 'decl');
    expect(decl?.t === 'decl' ? decl.verdict : undefined).toEqual([
      { k: 'settled', from: './b' },
      { k: 'primitive', from: './b', name: 'b' },
    ]);
  });

  it('keeps both readings of a registration, the plain statement and the registration', () => {
    const s = summary("it('t', () => {});", 'a.spec.ts');
    const [item] = s.items;
    expect(item?.t).toBe('stmt');
    expect(
      item?.t === 'stmt' ? [item.code.fns.length, item.reg?.kind] : [],
    ).toEqual([1, 'test']);
  });
});

describe('a type specifier is no value', () => {
  const shape = (text: string) => {
    const s = summary(text);
    return {
      items: s.items.map((i) => [
        i.t,
        'local' in i ? i.local : 'exported' in i ? i.exported : '',
      ]),
      exports: s.exports,
      imports: s.imports,
      loads: s.loads,
    };
  };

  it('`export { type A, b } from` re-exports b only and loads its source', () => {
    expect(shape("export { type A, b } from './x';")).toEqual({
      items: [['reexport', 'b']],
      exports: [{ k: 'from', name: 'b', from: './x', imported: 'b' }],
      imports: [],
      loads: ['./x'],
    });
  });

  it('`export { type A } from` exports nothing and loads its source', () => {
    expect(shape("export { type A } from './x';")).toEqual({
      items: [],
      exports: [],
      imports: [],
      loads: ['./x'],
    });
  });

  it('an import keeps only its value specifiers; one with only type specifiers is a load', () => {
    expect(
      shape("import { type A, b } from './x';\nexport const f = () => [b];"),
    ).toMatchObject({
      items: [
        ['import', 'b'],
        ['decl', ''],
      ],
      imports: [{ local: 'b', from: './x', imported: 'b' }],
      loads: ['./x'],
    });
    expect(shape("import { type A } from './x';")).toEqual({
      items: [],
      exports: [],
      imports: [],
      loads: ['./x'],
    });
    expect(
      shape("import { type A } from './x';\nexport { A };").exports,
    ).toEqual([]);
    expect(
      shape('interface I {}\nconst v = 1;\nexport { I, v };').exports,
    ).toEqual([{ k: 'local', name: 'v', local: 'v' }]);
  });
});

describe('specifiers', () => {
  it('lists every kind the tree resolves, sorted, each once', () => {
    const s = summary(
      [
        "import { a } from './imp';",
        "import './fx';",
        "import { type T } from './types';",
        "export { b } from './rex';",
        "export { type U } from './typeRex';",
        "export * from './star';",
        "export * as ns from './starNs';",
        "import { vi } from 'vitest';",
        "vi.mock('./mocked');",
        "export const f = () => import('./dyn');",
        'export const g = (p) => import(p);',
        'export const h = () => a;',
        "import { a as again } from './imp';",
      ].join('\n'),
      'a.spec.ts',
    );
    expect(specifiers(s)).toEqual([
      './dyn',
      './fx',
      './imp',
      './mocked',
      './rex',
      './star',
      './starNs',
      './typeRex',
      './types',
      'vitest',
    ]);
  });
});

describe('the two phases', () => {
  it('tree.ts imports no phase-1 module at run time', () => {
    const path = new URL('./tree.ts', import.meta.url);
    const parsed = parse('tree.ts', readFileSync(path, 'utf8'));
    const phase1 = [
      './parse',
      './written',
      './normal',
      './scope',
      './forms',
      './registration',
    ];
    const imports = (parsed?.program.body ?? []).filter(
      (s) => s.type === 'ImportDeclaration',
    );
    expect(imports.length).toBeGreaterThan(0);
    for (const s of imports) {
      const source = String(s.source.value);
      const typeOnly =
        s.importKind === 'type' ||
        s.specifiers.every(
          (x) => x.type === 'ImportSpecifier' && x.importKind === 'type',
        );
      if (phase1.includes(source) || source === './summary')
        expect([source, typeOnly]).toEqual([source, true]);
    }
    expect(
      parsed?.program.body.some(
        (s) =>
          s.type === 'ExportAllDeclaration' ||
          (s.type === 'ExportNamedDeclaration' && s.source !== null),
      ),
    ).toBe(false);
  });
});
