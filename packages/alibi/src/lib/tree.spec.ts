import { knownGlobals } from './forms';
import { parse } from './parse';
import { specifiers, summarize, type FileSummary } from './summary';
import { NATIVE_FACTS } from './facts.support';
import {
  READ,
  SOURCE_FACTS,
  tree,
  type Project,
  type Target,
  type Tree,
} from './tree';

const OPTIONS = { known: knownGlobals(true), runnerGlobals: true };

function normalize(path: string): string {
  const out: string[] = [];
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return out.join('/');
}

/** A resolver for relative specifiers; anything bare is a package, a `.json` file is not source. */
function resolver(files: Record<string, string>) {
  return (from: string, spec: string): Target => {
    if (!spec.startsWith('.'))
      return {
        k: 'package',
        name: spec.split('/')[0] ?? spec,
        key: '1.0.0',
        inlined: spec === 'inlined',
      };
    const dir = from.split('/').slice(0, -1).join('/');
    const base = normalize(`${dir}/${spec}`);
    if (base.endsWith('.json'))
      return { k: 'other', path: base, query: '', hash: 'h' };
    for (const path of [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`])
      if (path in files) return { k: 'file', path };
    return { k: 'missing' };
  };
}

/** A resolve map that records every key the tree asks for. */
class Asked extends Map<string, Target> {
  readonly asked = new Set<string>();

  override get(key: string): Target | undefined {
    this.asked.add(key);
    return super.get(key);
  }
}

const built: Project[] = [];

afterEach(() => {
  for (const p of built.splice(0)) {
    const listed = new Set<string>();
    for (const [path, s] of p.files)
      if (s !== 'does not parse')
        for (const spec of specifiers(s)) listed.add(`${path}\n${spec}`);
    for (const [path, read] of p.reads ?? [])
      for (const f of read) listed.add(`${path}\n${f}`);
    for (const [key, matched] of p.globs ?? [])
      for (const x of matched) listed.add(`${key.split('\n')[0]}\n${x}`);
    expect(
      [...(p.resolve as Asked).asked].filter((k) => !listed.has(k)),
    ).toEqual([]);
  }
});

function project(
  files: Record<string, string>,
  rest: Partial<Omit<Project, 'files' | 'resolve'>> = {},
): Project {
  const resolve = resolver(files);
  const p: Project = {
    files: new Map(),
    resolve: new Asked(),
    specs: Object.keys(files).filter((f) => f.endsWith('.spec.ts')),
    setup: [],
    facts: SOURCE_FACTS,
    ...rest,
  };
  for (const [path, text] of Object.entries(files)) {
    const parsed = parse(path, text);
    const s: FileSummary | 'does not parse' = parsed
      ? summarize(parsed, OPTIONS)
      : 'does not parse';
    p.files.set(path, s);
    if (s !== 'does not parse')
      for (const spec of specifiers(s))
        p.resolve.set(`${path}\n${spec}`, resolve(path, spec));
  }
  built.push(p);
  return p;
}

const build = (
  files: Record<string, string>,
  rest?: Partial<Omit<Project, 'files' | 'resolve'>>,
): Tree => tree(project(files, rest));

const ids = (t: Tree) =>
  [...t.units.keys()].filter((id) => !id.startsWith('load:'));
const deps = (t: Tree, id: string) =>
  [...new Set(t.units.get(id)?.deps ?? [])].sort();
const expands = (t: Tree, id: string) =>
  [...new Set(t.units.get(id)?.expands ?? [])].sort();
const statements = (t: Tree, path: string) =>
  t.all().get(`statements:${path}`)?.split('\n').filter(Boolean) ?? [];

describe('the items of the model on real syntax', () => {
  it('import: one unit per specifier, deps on the way to the declaration', () => {
    const t = build({
      'a.ts': "import d, { x as y } from './b';\nexport const a = () => y + d;",
      'b.ts': 'export const x = 1;\nexport default function () {}',
    });
    expect(ids(t)).toContain('imp:a.ts#d');
    expect(deps(t, 'imp:a.ts#y')).toEqual(['decl:b.ts#x']);
    expect(deps(t, 'imp:a.ts#d')).toEqual(['decl:b.ts#default']);
    expect(deps(t, 'fn:a.ts#a')).toEqual(['imp:a.ts#d', 'imp:a.ts#y']);
  });

  it('importNs: a unit with no deps; a member read follows the name, a whole read expands', () => {
    const t = build({
      'a.ts':
        "import * as ns from './b';\nexport const one = () => ns.x;\nexport const all = () => ns;",
      'b.ts': 'export const x = 1;\nexport const z = 2;',
    });
    expect(deps(t, 'imp:a.ts#ns')).toEqual([]);
    expect(deps(t, 'fn:a.ts#one')).toEqual(['decl:b.ts#x', 'imp:a.ts#ns']);
    expect(expands(t, 'fn:a.ts#one')).toEqual([]);
    expect(deps(t, 'fn:a.ts#all')).toEqual(['imp:a.ts#ns']);
    expect(expands(t, 'fn:a.ts#all')).toEqual(['b.ts']);
    expect(
      [...t.closure(['fn:a.ts#all'], [], [])].map(([k]) => k).sort(),
    ).toEqual([
      'decl:b.ts#x',
      'decl:b.ts#z',
      'exports:b.ts',
      'fn:a.ts#all',
      'imp:a.ts#ns',
    ]);
  });

  it('importFx: `import "x"` and an import of types only make no unit and still load', () => {
    const t = build({
      'a.spec.ts':
        "import './b';\nimport { type T } from './c';\nit('t', () => {});",
      'b.ts': 'console.log(1);',
      'c.ts': 'console.log(2);',
    });
    expect(ids(t).filter((id) => id.startsWith('imp:'))).toEqual([]);
    expect(t.loadProgram(['a.spec.ts']).modules).toEqual([
      'a.spec.ts',
      'b.ts',
      'c.ts',
    ]);
  });

  it('an `export { type A } from` still loads its source', () => {
    const t = build({
      'a.ts': "export { type A } from './b';",
      'b.ts': 'console.log(1);',
    });
    expect(t.loadProgram(['a.ts']).modules).toEqual(['a.ts', 'b.ts']);
    expect(t.exportNames('a.ts')).toEqual([]);
  });

  it('exportAll: one unit per star with its place among the stars; every star is on a name’s way', () => {
    const t = build({
      'a.ts': "export * from './b';\nexport * from './c';",
      'b.ts': 'export const x = 1;',
      'c.ts': 'export const y = 2;',
    });
    expect(t.units.get('xall:a.ts#b.ts')?.text).toMatch(/ #0$/);
    expect(t.units.get('xall:a.ts#c.ts')?.text).toMatch(/ #1$/);
    const u = build({
      'u.ts': "import { y } from './a';\nexport const f = () => y;",
      'a.ts': "export * from './b';\nexport * from './c';",
      'b.ts': 'export const x = 1;',
      'c.ts': 'export const y = 2;',
    });
    expect(deps(u, 'imp:u.ts#y')).toEqual([
      'decl:c.ts#y',
      'xall:a.ts#b.ts',
      'xall:a.ts#c.ts',
    ]);
  });

  it('reexport: one unit per specifier, deps on the way on', () => {
    const t = build({
      'a.ts': "export { x as y, z } from './b';",
      'b.ts': 'export const x = 1, z = 2;',
    });
    expect(deps(t, 'rex:a.ts#y')).toEqual(['decl:b.ts#x']);
    expect(deps(t, 'rex:a.ts#z')).toEqual(['decl:b.ts#z']);
    expect(t.exportNames('a.ts')).toEqual(['y', 'z']);
  });

  it('decl: by reference carries its place among the statements; otherwise it is a statement', () => {
    const t = build({
      'a.ts': 'f();\nexport const a = 1;\nexport const b = f();\nconst c = 2;',
    });
    expect(t.units.get('decl:a.ts#a')?.text).toMatch(/ @1$/);
    expect(t.units.get('decl:a.ts#c')?.text).toMatch(/ @2$/);
    expect(statements(t, 'a.ts')).toHaveLength(2);
    expect(deps(t, 'load:a.ts')).toEqual(['decl:a.ts#b']);
  });

  it('decl: `exported` also when an `export { a }` names it, and its text says so', () => {
    const one = build({ 'a.ts': 'const a = 1;' });
    const two = build({ 'a.ts': 'const a = 1;\nexport { a as b };' });
    expect(one.units.get('decl:a.ts#a')?.text).not.toBe(
      two.units.get('decl:a.ts#a')?.text,
    );
    expect(two.exportNames('a.ts')).toEqual(['b']);
    const u = build({
      'u.ts': "import { b } from './a';",
      'a.ts': 'const a = 1;\nexport { a as b };',
    });
    expect(deps(u, 'imp:u.ts#b')).toEqual(['decl:a.ts#a']);
  });

  it('func: the shell is the declaration unit, the body a function unit', () => {
    const t = build({
      'a.ts': 'export async function f(a, b = 1) { return a; }',
    });
    expect(ids(t)).toEqual(['decl:a.ts#f', 'fn:a.ts#f']);
    const other = build({
      'a.ts': 'export async function f(a, b = 2) { return b; }',
    });
    expect(other.units.get('decl:a.ts#f')?.text).toBe(
      t.units.get('decl:a.ts#f')?.text,
    );
    expect(other.units.get('fn:a.ts#f')?.text).not.toBe(
      t.units.get('fn:a.ts#f')?.text,
    );
    const shape = build({
      'a.ts': 'export async function f(a, b) { return a; }',
    });
    expect(shape.units.get('decl:a.ts#f')?.text).not.toBe(
      t.units.get('decl:a.ts#f')?.text,
    );
    expect(statements(t, 'a.ts')).toEqual([]);
  });

  it('class: a shell, a unit per method, getter, setter and constructor', () => {
    const t = build({
      'a.ts':
        'export class C {\n static s = () => 1;\n f = () => 2;\n constructor(x) {}\n m() {}\n get g() { return 1; }\n get p() { return 1; }\n set p(v) {}\n}',
    });
    expect(ids(t)).toEqual([
      'decl:a.ts#C',
      'fn:a.ts#C.s',
      'fn:a.ts#C.f',
      'fn:a.ts#C.m',
      'fn:a.ts#C.g',
      'fn:a.ts#C.get p',
      'fn:a.ts#C.set p',
      'fn:a.ts#C.constructor',
    ]);
    expect(statements(t, 'a.ts')).toEqual([]);
  });

  it('class: a computed member name, a static block or a decorator makes a statement', () => {
    const computed = build({ 'a.ts': "const k = 'x';\nclass C { [k]() {} }" });
    expect(ids(computed)).toContain('fn:a.ts#C.[computed]');
    expect(statements(computed, 'a.ts')).toHaveLength(1);
    expect(
      statements(build({ 'a.ts': 'class C { static { } }' }), 'a.ts'),
    ).toHaveLength(1);
    expect(
      statements(
        build({ 'a.ts': 'const d = (x) => x;\n@d class C {}' }),
        'a.ts',
      ),
    ).toHaveLength(1);
  });

  it('class: a base imported from a settled class keeps it by reference; an assigned one does not', () => {
    const ok = build({
      'a.ts': "import { B } from './b';\nclass C extends B {}",
      'b.ts': 'export class B {}',
    });
    expect(statements(ok, 'a.ts')).toEqual([]);
    const assigned = build({
      'a.ts': "import { B } from './b';\nclass C extends B {}",
      'b.ts': 'export class B {}\nB = class {};',
    });
    expect(statements(assigned, 'a.ts')).toHaveLength(1);
    expect(deps(ok, 'decl:a.ts#C')).toEqual(['imp:a.ts#B']);
  });

  it('stmt: every other statement is in the load program, its references on the load unit', () => {
    const t = build({
      'a.ts': 'const a = 1;\nif (a) { console.log(a); }\nlet b;',
    });
    expect(statements(t, 'a.ts')).toHaveLength(2);
    expect(deps(t, 'load:a.ts')).toEqual(['decl:a.ts#a', 'decl:a.ts#b']);
  });
});

describe('the forms composed from the model’s items', () => {
  it('`export * as ns from`: a reexport whose way is the whole namespace', () => {
    const t = build({
      'u.ts': "import { ns } from './a';\nexport const f = () => ns;",
      'a.ts': "export * as ns from './b';",
      'b.ts': 'export const x = 1;',
    });
    expect(deps(t, 'imp:u.ts#ns')).toEqual(['rex:a.ts#ns']);
    expect(expands(t, 'rex:a.ts#ns')).toEqual(['b.ts']);
    expect([...t.closure(['fn:u.ts#f'], [], [])].map(([k]) => k)).toContain(
      'decl:b.ts#x',
    );
  });

  it('`export { x }` of an import: a reexport through that import’s unit', () => {
    const t = build({
      'u.ts': "import { x } from './a';",
      'a.ts': "import { x } from './b';\nexport { x };",
      'b.ts': 'export const x = 1;',
    });
    expect(deps(t, 'imp:u.ts#x')).toEqual(['rex:a.ts#x']);
    expect(deps(t, 'rex:a.ts#x')).toEqual(['imp:a.ts#x']);
    expect(deps(t, 'imp:a.ts#x')).toEqual(['decl:b.ts#x']);
  });

  it('`export default`: an expression is a decl named default; a function or class keeps its name', () => {
    const e = build({ 'a.ts': 'export default () => 1;' });
    expect(ids(e)).toEqual(['decl:a.ts#default', 'fn:a.ts#default']);
    const f = build({
      'a.ts': 'export default function g() {}',
      'u.ts': "import d from './a';",
    });
    expect(deps(f, 'imp:u.ts#d')).toEqual(['decl:a.ts#g']);
    const c = build({ 'a.ts': 'export default class {}' });
    expect(ids(c)).toEqual(['decl:a.ts#default']);
  });

  it('a declarator with a pattern: one statement, a decl unit per name with its text', () => {
    const t = build({
      'a.ts': 'const { a, b: [c] } = f();\nexport const g = () => a + c;',
    });
    expect(statements(t, 'a.ts')).toHaveLength(1);
    expect(t.units.get('decl:a.ts#a')?.text).toBe(
      t.units.get('decl:a.ts#c')?.text,
    );
    expect(deps(t, 'load:a.ts')).toEqual(['decl:a.ts#a', 'decl:a.ts#c']);
    expect(t.units.get('decl:a.ts#a')?.text).not.toMatch(/ @\d+$/);
  });

  it('an enum, a namespace, `import x = require()`, `export =`: statements that declare their name', () => {
    const t = build({
      'a.ts':
        "enum E { A }\nnamespace N { export const x = 1; }\nimport r = require('./b');\nconst e = () => [E, N, r];",
      'b.ts': '',
    });
    expect(statements(t, 'a.ts')).toHaveLength(3);
    expect(deps(t, 'load:a.ts')).toEqual([
      'decl:a.ts#E',
      'decl:a.ts#N',
      'decl:a.ts#r',
    ]);
    expect(deps(t, 'fn:a.ts#e')).toEqual([
      'decl:a.ts#E',
      'decl:a.ts#N',
      'decl:a.ts#r',
    ]);
    expect(
      statements(build({ 'a.cts': 'const x = 1;\nexport = x;' }), 'a.cts'),
    ).toHaveLength(1);
  });

  it('a `var` inside a top-level block, loop or branch: that statement declares the name', () => {
    const t = build({
      'a.ts':
        'for (var i = 0; i < 2; i++) {}\nif (1) { var v = 1; }\nexport const f = () => i + v;',
    });
    expect(statements(t, 'a.ts')).toHaveLength(2);
    expect(deps(t, 'fn:a.ts#f')).toEqual(['decl:a.ts#i', 'decl:a.ts#v']);
    expect(deps(t, 'load:a.ts')).toEqual(['decl:a.ts#i', 'decl:a.ts#v']);
  });

  it('a name declared by two statements leads to both', () => {
    const t = build({
      'a.ts': 'var a = 1;\nvar a = 2;\nexport const f = () => a;',
    });
    expect(deps(t, 'decl:a.ts#a')).toEqual(['decl:a.ts#a~1']);
  });

  it('function unit names: own name, then the declared name, then the key path, then λ', () => {
    const t = build({
      'a.ts':
        'const f = function own() {};\nconst g = () => {};\nconst o = { a: { b: () => 1 }, m() {} };\ncall(() => 2);\nlet h;\nh = () => 3;',
    });
    expect(ids(t).filter((id) => id.startsWith('fn:'))).toEqual([
      'fn:a.ts#own',
      'fn:a.ts#g',
      'fn:a.ts#o.a.b',
      'fn:a.ts#o.m',
      'fn:a.ts#λ',
      'fn:a.ts#λ~1',
    ]);
  });

  it('a nested function is named under its function’s unit, equal names counted', () => {
    const t = build({
      'a.ts':
        'function f() { const g = () => 1; const h = () => () => 2; return [g, h]; }\nfunction f2() {}',
    });
    expect(ids(t).filter((id) => id.startsWith('fn:'))).toEqual([
      'fn:a.ts#f',
      'fn:a.ts#f/g',
      'fn:a.ts#f/h',
      'fn:a.ts#f/h/λ',
      'fn:a.ts#f2',
    ]);
  });

  it('a dynamic import with a string literal expands its target; with anything else nothing', () => {
    const t = build({
      'a.ts':
        "export const f = () => import('./b');\nexport const g = (p) => import(p);",
      'b.ts': 'export const x = 1;',
    });
    expect(expands(t, 'fn:a.ts#f')).toEqual(['b.ts']);
    expect(expands(t, 'fn:a.ts#g')).toEqual([]);
    expect(t.loadProgram(['a.ts']).modules).toEqual(['a.ts']);
  });

  it('a unit that holds JSX refers to every module-level binding and import', () => {
    const t = build({
      'a.tsx':
        "import { h } from './b';\nconst k = 1;\nexport const C = () => <div />;",
      'b.ts': 'export const h = 1;',
    });
    expect(deps(t, 'fn:a.tsx#C')).toEqual([
      'decl:a.tsx#C',
      'decl:a.tsx#k',
      'imp:a.tsx#h',
    ]);
  });

  it('a decorated class: the types of its constructor parameters are references of the constructor and the shell', () => {
    const t = build({
      'a.ts':
        "import { Dep } from './b';\nconst dec = (x: unknown) => x;\n@dec class S { constructor(private d: Dep) {} }",
      'b.ts': 'export class Dep {}',
    });
    expect(deps(t, 'fn:a.ts#S.constructor')).toEqual(['imp:a.ts#Dep']);
    expect(deps(t, 'decl:a.ts#S')).toEqual(['decl:a.ts#dec', 'imp:a.ts#Dep']);
    const plain = build({
      'a.ts': "import { Dep } from './b';\nclass S { constructor(d: Dep) {} }",
      'b.ts': '',
    });
    expect(deps(plain, 'fn:a.ts#S.constructor')).toEqual([]);
  });
});

const SPEC = "import { describe, it } from 'vitest';\n";

describe('registrations, order and suites', () => {
  const t = build({
    'a.spec.ts': `${SPEC}const n = 'x';\nit('one', () => {});\nsetup();\ndescribe('s', () => {\n  const local = 1;\n  it(n, () => local);\n  describe('inner', () => {});\n});\nit('two', () => {}, 5000);`,
  });
  const tests = t.registered('a.spec.ts');

  it('a test callback is a unit named by its header; a suite body is no unit', () => {
    expect(tests).toHaveLength(3);
    expect(tests[0]).toMatch(/^fn:a\.spec\.ts#test .*"value":"one"/);
    expect(tests[1]).toMatch(
      /^fn:a\.spec\.ts#\{.*"value":"s".*\)\$test .*"name":"n".* @2$/,
    );
    expect(
      ids(t).filter((id) => id.startsWith('fn:') && !tests.includes(id)),
    ).toEqual([]);
  });

  it('registered, orderOf, sequenceOf, suitesOf, neighbors', () => {
    const [one, inSuite, two] = tests as [string, string, string];
    expect(t.orderOf('a.spec.ts', [one, two])).toBe(`t:${one} s s t:${two}`);
    expect(t.orderOf('a.spec.ts', [two], false)).toBe(`t:${two}`);
    const seq = t.sequenceOf('a.spec.ts').split(' ');
    expect(seq.filter((x) => x === '(' || x === ')')).toEqual([
      '(',
      '(',
      ')',
      ')',
    ]);
    expect(t.suitesOf('a.spec.ts')).toHaveLength(6);
    expect(t.neighbors('a.spec.ts', inSuite)).toMatch(/^s \| \($/);
    expect(t.neighbors('a.spec.ts', two)).toMatch(/\| \$$/);
    expect(t.neighbors('a.spec.ts', 'nothing')).toBe('missing');
  });

  it('a suite-body statement is in the load program under its suite; a registration is not', () => {
    const lines = statements(t, 'a.spec.ts');
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatch(/^\{.*"value":"s".*\}\): [0-9a-f]{64}$/);
    expect(deps(t, 'load:a.spec.ts')).toEqual([]);
  });

  it('the arguments go to the test and to the file’s registrations', () => {
    const [, inSuite] = tests as [string, string];
    expect(deps(t, inSuite)).toEqual(['decl:a.spec.ts#n']);
    expect(
      JSON.parse(t.reflected('a.spec.ts'))[1].map((x: string[]) => x[0]),
    ).toEqual(['decl:a.spec.ts#n']);
    const u = build({ 'a.spec.ts': `${SPEC}const n = 'x';\nit(n, () => {});` });
    expect(deps(u, u.registered('a.spec.ts')[0] ?? '')).toEqual([
      'decl:a.spec.ts#n',
    ]);
    expect(
      JSON.parse(u.reflected('a.spec.ts'))[1].map((x: string[]) => x[0]),
    ).toEqual(['decl:a.spec.ts#n']);
  });

  it('suite locals and suite bodies are known by position', () => {
    expect([...t.suiteLocal.values()]).toEqual([
      expect.stringMatching(/^suite:a\.spec\.ts#.*"value":"s".*#local$/),
    ]);
    expect(t.suiteBody.size).toBe(2);
    expect(t.regTest.size).toBe(3);
  });

  it('only in a spec file, by binding, with plain arguments', () => {
    const helper = build({ 'a.ts': `${SPEC}it('x', () => {});` });
    expect(helper.registered('a.ts')).toEqual([]);
    expect(statements(helper, 'a.ts')).toHaveLength(1);
    const local = build({
      'a.spec.ts': "const it = (n, f) => f();\nit('x', () => {});",
    });
    expect(local.registered('a.spec.ts')).toEqual([]);
    const table = build({
      'a.spec.ts': `${SPEC}const rows = [1];\nit.each(rows)('x', () => {});`,
    });
    expect(table.registered('a.spec.ts')).toEqual([]);
    const inPlace = build({
      'a.spec.ts': `${SPEC}it.each([1, 2])('x %i', (v) => {});`,
    });
    expect(inPlace.registered('a.spec.ts')).toHaveLength(1);
  });

  it('a condition decides: a name from a module in a cycle makes the call a statement', () => {
    const files = {
      'a.spec.ts': `${SPEC}import { n } from './b';\nit(n, () => {});`,
      'b.ts': "export const n = 'x';",
    };
    expect(build(files).registered('a.spec.ts')).toHaveLength(1);
    const cyc = build({
      ...files,
      'b.ts': "import './a.spec';\nexport const n = 'x';",
    });
    expect(cyc.registered('a.spec.ts')).toEqual([]);
  });

  it('the opt-out mark: above a registration, before the first statement, anywhere', () => {
    const marked = build({
      'a.spec.ts': `${SPEC}it('a', () => {});\n// alibi-always-run: reads the clock\nit('b', () => {});`,
    });
    const [a, b] = marked.registered('a.spec.ts') as [string, string];
    expect(marked.always.has(a)).toBe(false);
    expect(marked.always.has(b)).toBe(true);
    expect(b).toContain('/* alibi-always-run */ ');
    expect(marked.alwaysFile('a.spec.ts')).toBe(false);
    expect(marked.marked('a.spec.ts')).toBe(true);
    const file = build({
      'a.spec.ts': `// alibi-always-run\n${SPEC}describe('s', () => { it('a', () => {}); });`,
    });
    expect(file.alwaysFile('a.spec.ts')).toBe(true);
    expect([...file.always]).toEqual(file.registered('a.spec.ts'));
    const inside = build({
      'a.spec.ts': `${SPEC}import './b';\nit('a', () => {});`,
      'b.ts': 'export const f = () => { /* alibi-always-run */ };',
    });
    expect(inside.marked('a.spec.ts')).toBe(true);
    expect(inside.always.size).toBe(0);
  });

  it('a describe callback with an expression body has a body of that expression', () => {
    const t2 = build({
      'a.spec.ts': `${SPEC}describe('s', () => it('a', () => {}));`,
    });
    expect(t2.registered('a.spec.ts')).toHaveLength(1);
    expect(t2.suitesOf('a.spec.ts')).toHaveLength(3);
  });
});

describe('the load program, cycles and closures', () => {
  it('statements of every module in evaluation order, packages and other files on first load', () => {
    const t = build({
      'a.spec.ts':
        "import './b';\nimport 'lib';\nimport d from './d.json';\nimport './c';\nconsole.log(d);",
      'b.ts': "import './c';\nconsole.log('b');",
      'c.ts': "console.log('c');",
    });
    const { text, modules } = t.loadProgram(['a.spec.ts']);
    expect(modules).toEqual(['a.spec.ts', 'b.ts', 'c.ts']);
    expect(text.split('\n').map((l) => JSON.parse(l).slice(0, 2))).toEqual([
      ['environment', 'a.spec.ts'],
      ['statement', 'c.ts'],
      ['statement', 'b.ts'],
      ['package', 'pkg:lib'],
      ['other', 'd.json'],
      ['statement', 'a.spec.ts'],
    ]);
  });

  it('swapping two imports of modules with statements changes the load program', () => {
    const one = build({
      'a.ts': "import './b';\nimport './c';",
      'b.ts': 'f();',
      'c.ts': 'g();',
    });
    const two = build({
      'a.ts': "import './c';\nimport './b';",
      'b.ts': 'f();',
      'c.ts': 'g();',
    });
    expect(one.loadProgram(['a.ts']).text).not.toBe(
      two.loadProgram(['a.ts']).text,
    );
  });

  it('a cycle leaves a marker where each body runs, and an import from it is no settled read', () => {
    const t = build({
      'a.ts': "import { b } from './b';\nexport const a = b;",
      'b.ts':
        "import { a } from './a';\nexport const b = 1;\nexport const c = () => a;",
    });
    const kinds = t
      .loadProgram(['a.ts'])
      .text.split('\n')
      .map((l) => JSON.parse(l).slice(0, 2));
    expect(kinds).toEqual([
      ['body, in a cycle', 'b.ts'],
      ['body, in a cycle', 'a.ts'],
      ['statement', 'a.ts'],
    ]);
  });

  it('`export *` twice with the same name behind both: both stars on the way, and no single declaration', () => {
    const files = {
      'u.ts': "import { x } from './a';\nexport const y = x;",
      'a.ts': "export * from './b';\nexport * from './c';",
      'b.ts': 'export const x = 1;',
      'c.ts': 'export const x = 2;',
    };
    const t = build(files);
    expect(deps(t, 'imp:u.ts#x')).toEqual([
      'decl:b.ts#x',
      'decl:c.ts#x',
      'xall:a.ts#b.ts',
      'xall:a.ts#c.ts',
    ]);
    expect(t.exportNames('a.ts')).toEqual(['x']);
    expect(t.units.get('decl:u.ts#y')?.text).toMatch(/ @0$/);
    const sum = build({
      ...files,
      'u.ts': "import { x } from './a';\nexport const y = x + 1;",
    });
    expect(statements(sum, 'u.ts')).toHaveLength(1);
    const one = build({
      ...files,
      'c.ts': 'export const z = 2;',
      'u.ts': "import { x } from './a';\nexport const y = x + 1;",
    });
    expect(statements(one, 'u.ts')).toEqual([]);
  });

  it('a namespace read whole brings in every export, its stars on the way included', () => {
    const t = build({
      'a.ts': "import * as ns from './b';\nexport const f = () => ns;",
      'b.ts': "export const x = 1;\nexport * from './c';",
      'c.ts': 'export const y = 2;',
    });
    const c = t.closure(['fn:a.ts#f'], [], []);
    expect(c.get('exports:b.ts')).toBe('x,y');
    expect([...c.keys()]).toEqual(
      expect.arrayContaining(['decl:b.ts#x', 'decl:c.ts#y', 'xall:b.ts#c.ts']),
    );
  });

  it('the closure starts from statements and follows declarations across files', () => {
    const t = build({
      'a.spec.ts': "import { g } from './b';\ng();",
      'b.ts': "import { h } from './c';\nexport const g = () => h;",
      'c.ts': 'export function h() {}',
    });
    const modules = t.loadProgram(['a.spec.ts']).modules;
    expect([...t.closure([], [], modules).keys()].sort()).toEqual([
      'decl:b.ts#g',
      'imp:a.spec.ts#g',
    ]);
    expect([...t.closure(['fn:b.ts#g'], [], modules).keys()].sort()).toEqual([
      'decl:b.ts#g',
      'decl:c.ts#h',
      'fn:b.ts#g',
      'imp:a.spec.ts#g',
      'imp:b.ts#h',
    ]);
    expect(t.closure(['fn:nowhere'], [], []).get('fn:nowhere')).toBe('missing');
  });

  it('exportNames: own exports in written order then each star, sorted when bundled', () => {
    const files = {
      'a.ts':
        "export const z = 1;\nexport * from './b';\nexport function a() {}",
      'b.ts': 'export const m = 1;',
    };
    expect(build(files).exportNames('a.ts')).toEqual(['z', 'a', 'm']);
    expect(build(files, { facts: NATIVE_FACTS }).exportNames('a.ts')).toEqual([
      'a',
      'm',
      'z',
    ]);
  });

  it('a declaration is a statement in one project and by reference in another, by what it imports', () => {
    const a = "import { b } from './b';\nexport const a = b;";
    const plain = build({ 'a.ts': a, 'b.ts': 'export const b = 1;' });
    expect(statements(plain, 'a.ts')).toEqual([]);
    const mocked = build({
      'a.ts': a,
      'b.ts': 'export const b = 1;',
      'a.spec.ts': "import { vi } from 'vitest';\nvi.mock('./b');",
    });
    expect(statements(mocked, 'a.ts')).toHaveLength(1);
    const unreadable = build({
      'a.ts': a,
      'b.ts': 'export const b = 1;',
      'x.spec.ts': "import { vi } from 'vitest';\nvi.mock(name);",
    });
    expect(statements(unreadable, 'a.ts')).toHaveLength(1);
    const cjs = build({
      'a.ts': "import { b } from './b.cts';\nexport const a = b;",
      'b.cts': 'module.exports = { b: 1 };',
    });
    expect(statements(cjs, 'a.ts')).toHaveLength(1);
    const inlined = build({
      'a.ts': "import { b } from 'inlined';\nexport const a = b;",
    });
    expect(statements(inlined, 'a.ts')).toHaveLength(1);
    const pkg = build({
      'a.ts': "import { b } from 'lib';\nexport const a = b;",
    });
    expect(statements(pkg, 'a.ts')).toEqual([]);
    const notPrimitive = build({
      'a.ts': "import { b } from './b';\nexport const a = `${b}`;",
      'b.ts': 'export const b = {};',
    });
    expect(statements(notPrimitive, 'a.ts')).toHaveLength(1);
    const primitive = build({
      'a.ts': "import { b } from './b';\nexport const a = `${b}`;",
      'b.ts': "export const b = 'x' + 1;",
    });
    expect(statements(primitive, 'a.ts')).toEqual([]);
  });

  it('a file that does not parse, and a missing one', () => {
    const t = build({
      'a.spec.ts': "import './b';\nimport './nope';",
      'b.ts': 'const = ;',
    });
    expect(t.all().get('statements:b.ts')).toBe('does not parse');
    expect(
      t
        .loadProgram(['a.spec.ts'])
        .text.split('\n')
        .map((l) => JSON.parse(l)),
    ).toEqual([
      ['environment', 'a.spec.ts', '{"env":null,"options":null,"tags":[]}'],
      ['does not parse', 'b.ts'],
      ['missing', 'missing:./nope'],
    ]);
    expect(t.loadProgram(['gone.spec.ts']).text).toBe(
      '["missing","gone.spec.ts"]',
    );
  });

  it('all and projectKey change with a unit, a statement or a package', () => {
    const one = build({ 'a.ts': "import 'lib';\nexport const a = 1;" });
    const two = build({ 'a.ts': "import 'lib';\nexport const a = 2;" });
    expect(one.projectKey()).not.toBe(two.projectKey());
    const p = project({ 'a.ts': "import 'lib';\nexport const a = 1;" });
    p.resolve.set('a.ts\nlib', {
      k: 'package',
      name: 'lib',
      key: '2.0.0',
      inlined: false,
    });
    expect(tree(p).projectKey()).not.toBe(one.projectKey());
    expect([...one.all().keys()]).toEqual(['decl:a.ts#a', 'statements:a.ts']);
  });

  it('marked follows the setup files and dynamic roots', () => {
    const t = build(
      {
        'a.spec.ts': 'f();',
        'setup.ts': '// alibi-always-run\nf();',
        'd.ts': '/* alibi-always-run */ f();',
      },
      { setup: [] },
    );
    expect(t.marked('a.spec.ts')).toBe(false);
    expect(t.marked('a.spec.ts', ['d.ts'])).toBe(true);
    expect(
      build(
        { 'a.spec.ts': 'f();', 'setup.ts': '// alibi-always-run\nf();' },
        { setup: ['setup.ts'] },
      ).marked('a.spec.ts'),
    ).toBe(true);
  });
});

const ENV = ['@', 'vitest-environment'].join('');
const TAG = ['@', 'module-tag'].join('');

describe('what the whole file carries', () => {
  it('a kept comment that is no pure annotation and no mark is a line of its module’s load text, wherever it stands', () => {
    const pragma = (h: string) =>
      build({
        'a.spec.ts': `${SPEC}/** @jsx ${h} */\nit('t', () => {});\nconst f = () => /* #__PURE__ */ g();`,
      });
    const one = pragma('h1');
    expect(statements(one, 'a.spec.ts')).toEqual(['comments: ["* @jsx h1"]']);
    expect(one.loadProgram(['a.spec.ts']).text).not.toBe(
      pragma('h2').loadProgram(['a.spec.ts']).text,
    );
    const inside = (h: string) =>
      build({ 'a.ts': `export function f() { /** @jsx ${h} */ return 1; }` });
    expect(inside('h1').all().get('statements:a.ts')).not.toBe(
      inside('h2').all().get('statements:a.ts'),
    );
    const pure = build({
      'a.ts': 'const x = /* @__PURE__ */ f();\n// alibi-always-run\ng();',
    });
    expect(
      statements(pure, 'a.ts').some((l) => l.startsWith('comments:')),
    ).toBe(false);
  });

  it('the runner reads a spec file’s environment and tags from its raw text, a string literal included', () => {
    const env = (name: string) =>
      build({
        'a.spec.ts': `${SPEC}it('t', () => { const s = '${ENV} ${name}'; return s; });`,
      });
    const node = env('node').loadProgram(['a.spec.ts']).text;
    expect(node.split('\n')[0]).toBe(
      '["environment","a.spec.ts","{\\"env\\":\\"node\\",\\"options\\":null,\\"tags\\":[]}"]',
    );
    expect(env('jsdom').loadProgram(['a.spec.ts']).text).not.toBe(node);
    const tagged = build({
      'a.spec.ts': `// ${TAG} slow\n/* * ${TAG} db/x */\n/* ${ENV}-options {"a":1} */`,
    }).loadProgram(['a.spec.ts']).text;
    expect(JSON.parse(JSON.parse(tagged.split('\n')[0] ?? '[]')[2])).toEqual({
      env: null,
      options: '{"a":1} ',
      tags: ['slow', 'db/x'],
    });
    const helper = build({ 'a.ts': `const s = '${ENV} jsdom';` });
    expect(helper.loadProgram(['a.ts']).text).toBe('');
  });
});

describe('the shell of a function declaration', () => {
  it('a body change leaves the shell alone and changes the body, exported or not', () => {
    for (const exported of ['', 'export ']) {
      const one = build({ 'a.ts': `${exported}function f(a) { return a; }` });
      const two = build({
        'a.ts': `${exported}function f(a) { return a + 1; }`,
      });
      expect(two.units.get('decl:a.ts#f')?.text).toBe(
        one.units.get('decl:a.ts#f')?.text,
      );
      expect(two.units.get('fn:a.ts#f')?.text).not.toBe(
        one.units.get('fn:a.ts#f')?.text,
      );
    }
  });
});

describe('watched bindings', () => {
  const t = build({
    'a.ts':
      'export let n = 0;\nexport const o = {};\nexport const quiet = 1;\nexport function inc() { n++; }',
    'b.ts': "export * from './a';",
    'c.ts':
      "import { o, quiet } from './b';\nimport * as ns from './a';\nimport lib from 'lib';\nimport d from './d';\no.x = 1;\nns.o;\nexport const f = () => [quiet, lib, d];",
    'd.ts': 'export const v = 1;',
  });

  it('a binding its own file assigns is watched', () => {
    expect(t.watchedKey('a.ts', 'n')).toBe('decl:a.ts#n');
  });

  it('a property write through an import, followed home through `export *`, watches the home', () => {
    expect(t.watchedKey('a.ts', 'o')).toBe('decl:a.ts#o');
    expect(t.watchedKey('c.ts', 'o')).toBe('decl:a.ts#o');
  });

  it('nothing for an unwritten binding, a namespace, a package, a default import with no declaration', () => {
    expect(t.watchedKey('a.ts', 'quiet')).toBeUndefined();
    expect(t.watchedKey('c.ts', 'quiet')).toBeUndefined();
    expect(t.watchedKey('c.ts', 'ns')).toBeUndefined();
    expect(t.watchedKey('c.ts', 'lib')).toBeUndefined();
    expect(t.watchedKey('c.ts', 'd')).toBeUndefined();
    expect(t.watchedKey('nowhere.ts', 'n')).toBeUndefined();
  });

  it('the watched set is every unit a watched key answers, also before any key was asked', () => {
    const fresh = build({
      'a.ts':
        'export let n = 0;\nexport const o = {};\nexport function inc() { n++; }',
      'c.ts': "import { o } from './a';\no.x = 1;",
    });
    expect([...fresh.watchedSet()].sort()).toEqual([
      'decl:a.ts#n',
      'decl:a.ts#o',
    ]);
    expect([...t.watchedSet()].sort()).toEqual(['decl:a.ts#n', 'decl:a.ts#o']);
  });
});

describe('a registration by the position the runner reports', () => {
  const text = `${SPEC}it('plain', () => {});\nit.skip('skip', () => {});\nit\n  .concurrent('c', () => {});\nit.each([1, 2])('each %i', (v) => {});\ndescribe('s', () => {\n  it('inner', () => {});\n});`;
  const t = build({ 'a.spec.ts': text });
  const at = (needle: string, from = 0) => text.indexOf(needle, from);

  it('a plain call at its callee, a member call at its property, a call of a call at the end of its callee', () => {
    expect(t.registrationAt('a.spec.ts', at("it('plain'"))?.kind).toBe('test');
    expect(t.registrationAt('a.spec.ts', at('skip('))?.kind).toBe('test');
    expect(t.registrationAt('a.spec.ts', at('concurrent('))?.kind).toBe('test');
    expect(t.registrationAt('a.spec.ts', at("('each"))?.kind).toBe('test');
    expect(t.registrationAt('a.spec.ts', at("('each") - 1)).toBeUndefined();
    expect(t.registrationAt('a.spec.ts', at("describe('s'"))?.kind).toBe(
      'describe',
    );
    expect(t.registrationAt('a.spec.ts', at("it('inner'"))?.kind).toBe('test');
    expect(t.registrationAt('a.spec.ts', at('it.skip'))).toBeUndefined();
  });

  it('names the callback by the key regTest and suiteBody use', () => {
    const r = t.registrationAt('a.spec.ts', at("it('plain'"));
    expect(t.regTest.has(r?.callback ?? '')).toBe(true);
    const s = t.registrationAt('a.spec.ts', at("describe('s'"));
    expect(t.suiteBody.has(s?.callback ?? '')).toBe(true);
  });

  it('two tests on one line are told apart', () => {
    const line = `${SPEC}it('a', () => {}); it('b', () => {});`;
    const two = build({ 'a.spec.ts': line });
    const a = two.registrationAt('a.spec.ts', SPEC.length);
    const b = two.registrationAt('a.spec.ts', line.indexOf("it('b'"));
    expect([a?.kind, b?.kind]).toEqual(['test', 'test']);
    expect(a?.callback).not.toBe(b?.callback);
  });
});

describe('a call of a call is reported at the end of its callee (measured on vitest 5.1.0)', () => {
  it('also when a space or a comment stands before the `(`', () => {
    const text = `${SPEC}it.each([3])  ('spaced', (v) => {});\nit.each([4])/* c */('commented', (v) => {});`;
    const t = build({ 'a.spec.ts': text });
    for (const callee of ['it.each([3])', 'it.each([4])']) {
      const end = text.indexOf(callee) + callee.length;
      expect(t.registrationAt('a.spec.ts', end)?.kind).toBe('test');
    }
  });
});

describe('ways through stars are walked once per module', () => {
  const diamond = (depth: number) => {
    const files: Record<string, string> = {
      'u.ts': "import { leaf } from './l0a';\nexport const f = () => leaf;",
    };
    for (let d = 0; d < depth; d++)
      for (const side of ['a', 'b'])
        files[`l${d}${side}.ts`] =
          `export * from './l${d + 1}a';\nexport * from './l${d + 1}b';`;
    files[`l${depth}a.ts`] = 'export const leaf = 1;';
    files[`l${depth}b.ts`] = 'export const other = 2;';
    return files;
  };

  for (const depth of [16, 18, 40])
    it(`a diamond of stars ${depth} deep builds in well under a second`, () => {
      const start = performance.now();
      const t = build(diamond(depth));
      const c = t.closure(['fn:u.ts#f'], [], []);
      expect(performance.now() - start).toBeLessThan(500);
      expect(deps(t, 'imp:u.ts#leaf')).toHaveLength(4 * depth - 1);
      expect(c.has(`decl:l${depth}a.ts#leaf`)).toBe(true);
    });

  const lastOnly = (ids: string[]) =>
    ids.filter((id, i) => ids.lastIndexOf(id) === i);
  const call = (t: Tree, method: string, ...args: string[]) =>
    (Reflect.get(t, method) as (...a: string[]) => unknown).apply(t, args);

  it('gives the way-by-way answer, each unit at its last place, on star graphs with and without cycles', () => {
    let seed = 7;
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    for (let round = 0; round < 150; round++) {
      const n = 3 + rnd(5);
      const files: Record<string, string> = {};
      for (let i = 0; i < n; i++) {
        const lines: string[] = [];
        if (rnd(3) === 0) lines.push(`export const x = ${i};`);
        if (rnd(4) === 0) lines.push(`export { y as z } from './m${rnd(n)}';`);
        if (rnd(4) === 0) lines.push(`export const y = ${i};`);
        for (let k = rnd(3); k > 0; k--) {
          const to = round % 2 === 0 ? i + 1 + rnd(n) : rnd(n);
          if (to < n && to !== i) lines.push(`export * from './m${to}';`);
        }
        files[`m${i}.ts`] = lines.join('\n');
      }
      const t = build(files);
      for (let i = 0; i < n; i++)
        for (const name of ['x', 'y', 'z', '*']) {
          const path = `m${i}.ts`;
          const paths = call(t, 'chainPaths', path, name) as string[];
          expect(call(t, 'chain', path, name)).toEqual(lastOnly(paths));
          expect(call(t, 'declared', path, name)).toEqual(
            call(t, 'declaredPaths', path, name),
          );
        }
    }
  });
});

describe('an atom holds only if every module on the name’s way is settled', () => {
  const spec =
    "vi.mock('./a', () => ({ x: 5n, B: 5 }));\nimport './z';\ntest('t', () => {});";

  it('a primitive re-exported from a mocked module is no primitive', () => {
    const files = {
      'a.ts': 'export const x = 1;',
      'b.ts': "export { x } from './a';",
      'z.ts': "import { x } from './b';\nexport const y = x + 1;",
    };
    expect(statements(build(files), 'z.ts')).toEqual([]);
    expect(
      statements(build({ ...files, 'p.spec.ts': spec }), 'z.ts'),
    ).toHaveLength(1);
  });

  it('a class re-exported from a mocked module is no settled base', () => {
    const files = {
      'a.ts': 'export class B {}',
      'b.ts': "export { B } from './a';",
      'z.ts': "import { B } from './b';\nexport class A extends B {}",
    };
    expect(statements(build(files), 'z.ts')).toEqual([]);
    expect(
      statements(build({ ...files, 'p.spec.ts': spec }), 'z.ts'),
    ).toHaveLength(1);
  });

  it('a mock two stars away, and a bare read through a mocked re-export', () => {
    const files = {
      'a.ts': 'export const x = 1;',
      'c.ts': "export * from './a';",
      'b.ts': "export * from './c';",
      'z.ts':
        "import { x } from './b';\nexport const y = x + 1;\nexport const w = x;",
    };
    expect(statements(build(files), 'z.ts')).toEqual([]);
    expect(
      statements(build({ ...files, 'p.spec.ts': spec }), 'z.ts'),
    ).toHaveLength(2);
  });

  it('a namespace read is settled only when every module of the namespace is', () => {
    const files = {
      'a.ts': 'export const x = 1;',
      'b.ts': "export * from './a';",
      'z.ts': "import * as ns from './b';\nexport const w = ns.x;",
    };
    expect(statements(build(files), 'z.ts')).toEqual([]);
    expect(
      statements(build({ ...files, 'p.spec.ts': spec }), 'z.ts'),
    ).toHaveLength(1);
  });
});

describe('a file too deep for the walk is summarized coarsely', () => {
  const deep: Record<string, string> = {
    array: `export const a = ${'['.repeat(1000)}${']'.repeat(1000)};`,
    arrows: `export const a = ${'() => '.repeat(3000)}1;`,
    blocks: `${'{'.repeat(3000)}${'}'.repeat(3000)}`,
    binary: `export const a = ${Array.from({ length: 3000 }, () => '1').join(' + ')};`,
    members: `export const a = x${'.y'.repeat(3000)};`,
  };
  const head =
    "import { b } from './b';\nimport './c';\nexport * from './d';\n";

  for (const [form, body] of Object.entries(deep))
    it(`${form}: one statement, the imports in order, a change anywhere changes it`, () => {
      const files = {
        'a.spec.ts': "import { later } from './deep';\nconsole.log(later);",
        'deep.ts': `${head}${body}\nexport const later = 1;`,
        'b.ts': "export const b = 1;\nconsole.log('b');",
        'c.ts': "console.log('c');",
        'd.ts': 'export const dd = 1;',
      };
      const p = project(files);
      const s = p.files.get('deep.ts');
      expect(s !== 'does not parse' && s?.coarse).toBe('depth');
      const t = tree(p);
      expect(statements(t, 'deep.ts')).toHaveLength(1);
      expect(t.loadProgram(['a.spec.ts']).modules).toEqual([
        'a.spec.ts',
        'deep.ts',
        'b.ts',
        'c.ts',
        'd.ts',
      ]);
      expect(deps(t, 'imp:a.spec.ts#later')).toEqual(['decl:deep.ts#(file)']);
      expect(deps(t, 'decl:deep.ts#(file)')).toEqual(['imp:deep.ts#b']);
      expect(t.exportNames('deep.ts')).toEqual(
        form === 'blocks' ? ['later', 'dd'] : ['a', 'later', 'dd'],
      );
      const changed = tree(
        project({
          ...files,
          'deep.ts': `${head}${body}\nexport const later = 2;`,
        }),
      );
      expect(statements(changed, 'deep.ts')).not.toEqual(
        statements(t, 'deep.ts'),
      );
      expect(t.registered('deep.ts')).toEqual([]);
      expect(ids(t).filter((id) => id.startsWith('fn:deep.ts'))).toEqual([]);
    });
});

describe('import.meta.glob', () => {
  const files = {
    'reg.ts': 'export const registry: string[] = [];',
    'g.spec.ts':
      "import { registry } from './reg';\nimport.meta.glob('./mods/*.ts', { eager: true });\ntest('t', () => expect(registry).toEqual(['a']));",
    'mods/m1.ts': "import { registry } from '../reg';\nregistry.push('a');",
  };
  const globs = new Map([['g.spec.ts\n./mods/*.ts', ['mods/m1.ts']]]);

  it('an eager glob loads its matches before the file’s own imports, as vite hoists them', () => {
    const t = build(files, { globs });
    expect(t.loadProgram(['g.spec.ts']).modules).toEqual([
      'g.spec.ts',
      'mods/m1.ts',
      'reg.ts',
    ]);
    const v2 = build(
      {
        ...files,
        'mods/m1.ts': "import { registry } from '../reg';\nregistry.push('b');",
      },
      { globs },
    );
    expect(v2.loadProgram(['g.spec.ts']).text).not.toBe(
      t.loadProgram(['g.spec.ts']).text,
    );
  });

  it('a lazy glob makes its matches dynamic-import targets', () => {
    const t = build(
      {
        'a.ts':
          "export const load = () => import.meta.glob(['./mods/*.ts', '!./mods/x.ts']);",
        'mods/m1.ts': 'export const v = 1;',
      },
      {
        globs: new Map([
          ['a.ts\n["./mods/*.ts","!./mods/x.ts"]', ['mods/m1.ts']],
        ]),
      },
    );
    expect(expands(t, 'fn:a.ts#load')).toEqual(['mods/m1.ts']);
    expect(t.loadProgram(['a.ts']).modules).toEqual(['a.ts']);
  });

  it('a glob with no entry, and an unreadable glob, make every file that can load them run whole', () => {
    const none = build(files);
    expect(none.loadProgram(['g.spec.ts']).modules).toEqual([
      'g.spec.ts',
      'reg.ts',
    ]);
    expect(none.alwaysFile('g.spec.ts')).toBe(true);
    expect(build(files, { globs }).alwaysFile('g.spec.ts')).toBe(false);
    const unreadable = build({
      'a.ts':
        'const p = "./x/*";\nexport const all = () => import.meta.glob(p);',
      'u.spec.ts': "test('t', async () => { await import('./a'); });",
      'o.spec.ts': "test('t', () => {});",
    });
    expect(unreadable.alwaysFile('u.spec.ts')).toBe(true);
    expect(unreadable.alwaysFile('o.spec.ts')).toBe(false);
  });

  it('a match that Project.resolve holds for the importer is that target: a query is no source', () => {
    const p = project(
      {
        'q.spec.ts':
          "const raw = import.meta.glob('./mods/*.ts', { query: '?raw', eager: true });\ntest('t', () => {});",
        'mods/m1.ts': 'export const m = 1;',
      },
      {
        globs: new Map([['q.spec.ts\n./mods/*.ts', ['/mods/m1.ts?raw']]]),
      },
    );
    p.resolve.set('q.spec.ts\n/mods/m1.ts?raw', {
      k: 'other',
      path: 'mods/m1.ts',
      query: '?raw',
      hash: 'h1',
    });
    expect(tree(p).loadProgram(['q.spec.ts']).text).toContain(
      JSON.stringify(['other', 'mods/m1.ts?raw', 'h1']),
    );
  });

  it('is no specifier', () => {
    const s = project(files, { globs }).files.get('g.spec.ts');
    expect(s !== 'does not parse' && specifiers(s!)).toEqual(['./reg']);
  });
});

describe('watched module objects', () => {
  const files = {
    'm.ts': 'export let x = 1;\nx = 2;\nexport const y = 1;\nexport default 1;',
    'w1.ts': "import * as ns from './m';\nns.z = 1;",
    'w2.ts': "import * as ns from './m';\nns.default = 1;",
    'w3.ts': "import * as ns from './m';\nns['z'] = 1;",
    'w4.ts': "import * as ns from './m';\ndelete ns.z;",
    'w5.ts': "import * as ns from './m';\nns.z++;",
    'r.ts':
      "import * as other from './m';\nother.z;\nother.x;\nother.y;\nObject.keys(other);",
    'n.ts': "import * as q from './n2';\nq.k;\nObject.keys(q);",
    'n2.ts': 'export const k = 1;',
    'barrel.ts': "export * as space from './m2';",
    'm2.ts': 'export const v = 1;',
    'via.ts': "import { space } from './barrel';\nspace.w = 1;",
    'via2.ts': "import { space as s2 } from './barrel';\ns2.v;",
    'p.ts': "import * as pk from 'lib';\npk.z = 1;",
  };

  it('a property written on a namespace makes the module object watched, for every namespace of that module', () => {
    const t = build(files);
    for (const path of ['w1.ts', 'w2.ts', 'w3.ts', 'w4.ts', 'w5.ts'])
      expect(t.watchedKey(path, 'ns'), path).toBe('decl:m.ts#*');
    expect(t.watchedKey('r.ts', 'other')).toBe('decl:m.ts#*');
  });

  it('a member of a namespace that is a written export is that export; an unwritten one is nothing; no export is the object', () => {
    const t = build(files);
    expect(t.watchedKey('r.ts', 'other.x')).toBe('decl:m.ts#x');
    expect(t.watchedKey('r.ts', 'other.y')).toBeUndefined();
    expect(t.watchedKey('r.ts', 'other.z')).toBe('decl:m.ts#*');
  });

  it('a namespace re-exported by `export * as` and imported by name stands for its module', () => {
    const t = build(files);
    expect(t.watchedKey('via.ts', 'space')).toBe('decl:m2.ts#*');
    expect(t.watchedKey('via2.ts', 's2')).toBe('decl:m2.ts#*');
  });

  it('nothing for a namespace nobody writes through, nor for a package', () => {
    const t = build(files);
    expect(t.watchedKey('n.ts', 'q')).toBeUndefined();
    expect(t.watchedKey('n.ts', 'q.k')).toBeUndefined();
    expect(t.watchedKey('p.ts', 'pk')).toBeUndefined();
  });

  it('under bundled the module object is never recorded, an export read through a namespace still is', () => {
    const t = build(files, { facts: NATIVE_FACTS });
    expect(t.watchedKey('w1.ts', 'ns')).toBeUndefined();
    expect(t.watchedKey('r.ts', 'other')).toBeUndefined();
    expect(t.watchedKey('r.ts', 'other.x')).toBe('decl:m.ts#x');
  });
});

describe('the placements of a spec file', () => {
  const text = `${SPEC}it('a', () => {});\nit.each([1, 2])('each %i', (v) => {});\ndescribe('s', () => {\n  it('inner', () => {}); it('next', () => {});\n});\nit('after', () => {});\nfor (const n of [1]) it(\`loop \${n}\`, () => {});\n`;
  const files = {
    'a.spec.ts': text,
    'a.spec.ts:b.spec.ts': `${SPEC}it('other', () => {});\n`,
    'lib.ts': 'export const f = () => 1;',
  };

  it('are exactly the offsets at which registrationAt answers, with its answer, in file order', () => {
    const t = build(files);
    const listed = t.placements('a.spec.ts');
    const answered = [...Array(text.length + 1).keys()].flatMap((offset) => {
      const r = t.registrationAt('a.spec.ts', offset);
      return r === undefined ? [] : [{ offset, ...r }];
    });
    expect(listed).toEqual(answered);
    expect(listed.map((p) => p.kind)).toEqual([
      'test',
      'test',
      'describe',
      'test',
      'test',
      'test',
    ]);
  });

  it('hold nothing of another file whose path starts with this one, and nothing for a file that is no spec', () => {
    const t = build(files);
    expect(t.placements('a.spec.ts:b.spec.ts')).toHaveLength(1);
    expect(t.placements('a.spec.ts').some((p) => p.offset >= text.length)).toBe(
      false,
    );
    expect(t.placements('lib.ts')).toEqual([]);
    expect(t.placements('nowhere.spec.ts')).toEqual([]);
  });
});

describe('module objects reached by a name with no getter, and through namespaces in a row', () => {
  const files = {
    'm.ts': 'export const x = 1;',
    'a.ts': "import { q } from './m';\nq = 1;",
    'r.ts': "import { q as r } from './m';\nr;",
    'm2.ts': 'export const y = 0;',
    'w.ts': "import * as ns from './m2';\nns.z = 1;",
    'rd.ts': "import { w as zz } from './m2';\nzz;",
    'n2.ts': 'export const k = 1;',
    'quiet.ts': "import { nope } from './n2';\nnope;",
    'pkg.ts': "import { q } from 'lib';\nq = 1;",
    'n3.ts': 'export const k = 1;',
    'n3w.ts': "import * as n3 from './n3';\nn3.gone = 1;",
    'rx.ts': "export { gone } from './n3';",
    'rxr.ts': "import { gone } from './rx';\ngone;",
    'd1.ts': "export * as two from './d2';",
    'd2.ts': "export * as three from './d3';",
    'd3.ts': 'export const v = 1;',
    'deep.ts': "import * as one from './d1';\none.two.three.z = 1;",
    'deepr.ts': "import * as t3 from './d3';\nt3.z;",
    'barrel.ts': "export * as space from './s2';",
    's2.ts': 'export const y = 0;\nexport const obj = { p: 0 };\nobj.p = 2;',
    'pb.ts':
      "import * as b from './barrel';\nb.space.z = 1;\nb.space.obj.p = 1;",
    'pr.ts': "import * as m from './s2';\nm.z;",
    'a1.ts': "export * as sp from './t1';\nexport let c = 1;\nc = 3;",
    'a2.ts': "export * as sp from './t2';\nexport let c = 2;\nc = 4;",
    't1.ts': 'export const v = 1;',
    't2.ts': 'export const v = 2;',
    'amb.ts': "export * from './a1';\nexport * from './a2';",
    'aw.ts': "import * as am from './amb';\nam.sp.z = 1;",
    'an.ts': "import { sp, c } from './amb';\nsp.z;\nc;",
  };

  it('an assignment to an import the module has no export for is a write to that module object, and a read of it a read', () => {
    const t = build(files);
    expect(t.watchedKey('a.ts', 'q')).toBe('decl:m.ts#*');
    expect(t.watchedKey('r.ts', 'r')).toBe('decl:m.ts#*');
  });

  it('a read of an import with no getter is a read of the object a namespace writes', () => {
    const t = build(files);
    expect(t.watchedKey('rd.ts', 'zz')).toBe('decl:m2.ts#*');
  });

  it('a name re-exported from a module that lacks it reads the object of the module the way ends at', () => {
    const t = build(files);
    expect(t.watchedKey('rxr.ts', 'gone')).toBe('decl:n3.ts#*');
  });

  it('nothing when nobody writes the object, for a package, nor under bundled', () => {
    expect(build(files).watchedKey('quiet.ts', 'nope')).toBeUndefined();
    expect(build(files).watchedKey('pkg.ts', 'q')).toBeUndefined();
    const b = build(files, { facts: NATIVE_FACTS });
    expect(b.watchedKey('a.ts', 'q')).toBeUndefined();
    expect(b.watchedKey('r.ts', 'r')).toBeUndefined();
    expect(b.watchedKey('rd.ts', 'zz')).toBeUndefined();
  });

  it('a member chain is walked while each step is a namespace, any depth, and answers for the last', () => {
    const t = build(files);
    expect(t.watchedKey('deep.ts', 'one')).toBeUndefined();
    expect(t.watchedKey('deep.ts', 'one.two')).toBeUndefined();
    expect(t.watchedKey('deep.ts', 'one.two.three')).toBe('decl:d3.ts#*');
    expect(t.watchedKey('deepr.ts', 't3')).toBe('decl:d3.ts#*');
    expect(t.watchedKey('pb.ts', 'b.space')).toBe('decl:s2.ts#*');
    expect(t.watchedKey('pr.ts', 'm')).toBe('decl:s2.ts#*');
  });

  it('a chain that leaves the namespaces at an ordinary export is that export, and nothing past it', () => {
    const t = build(files);
    expect(t.watchedKey('pb.ts', 'b.space.obj')).toBe('decl:s2.ts#obj');
    expect(t.watchedKey('pb.ts', 'b.space.obj.p')).toBeUndefined();
  });

  it('a name two stars bring is the first star’s, a namespace as a binding', () => {
    const t = build(files);
    expect(t.watchedKey('aw.ts', 'am.sp')).toBe('decl:t1.ts#*');
    expect(t.watchedKey('an.ts', 'sp')).toBe('decl:t1.ts#*');
    expect(t.watchedKey('an.ts', 'c')).toBe('decl:a1.ts#c');
  });

  it('an import of a name that resolves to no export depends on the module’s export set; one with a home does not', () => {
    const t = build(files);
    const keys = (fns: string[], loads: string[] = []) => [
      ...t.closure(fns, [], loads).keys(),
    ];
    expect(keys(['imp:r.ts#r'])).toContain('exports:m.ts');
    expect(keys(['imp:quiet.ts#nope'])).toContain('exports:n2.ts');
    expect(keys(['imp:rxr.ts#gone'])).toContain('exports:n3.ts');
    expect(keys([], ['pr.ts'])).toContain('exports:s2.ts');
    expect(keys(['imp:an.ts#c'])).toContain('decl:a1.ts#c');
    expect(
      keys(['imp:an.ts#c']).filter((k) => k.startsWith('exports:')),
    ).toEqual([]);
    expect(keys(['imp:pkg.ts#q'])).toEqual(['imp:pkg.ts#q']);
  });
});

describe('`export *` never brings `default`', () => {
  const files = {
    'n.ts':
      'export let v = 0;\nv = 1;\nconst o = { p: 0 };\no.p = 1;\nexport { o as default };',
    'barrel.ts': "export * from './n';",
    'rex.ts': "export { default } from './n';",
    'c.ts':
      "import d from './barrel';\nimport { v } from './barrel';\nimport e from './rex';\nimport * as b from './barrel';\nexport const f = () => [d, v, e, b.default];",
  };
  const written = {
    ...files,
    'bw.ts': "import * as b from './barrel';\nb.default = 1;",
  };

  it('a default import through a barrel of stars reads the barrel’s object, not the star’s module', () => {
    expect(build(files).watchedKey('c.ts', 'd')).toBeUndefined();
    expect(build(written).watchedKey('c.ts', 'd')).toBe('decl:barrel.ts#*');
  });

  it('so does `default` read off the barrel’s namespace', () => {
    expect(build(files).watchedKey('c.ts', 'b.default')).toBeUndefined();
    expect(build(written).watchedKey('c.ts', 'b.default')).toBe(
      'decl:barrel.ts#*',
    );
  });

  it('a named import through the same barrel still ends at its declaration', () => {
    expect(build(files).watchedKey('c.ts', 'v')).toBe('decl:n.ts#v');
    expect(build(written).watchedKey('c.ts', 'v')).toBe('decl:n.ts#v');
  });

  it('`export { default } from` still brings it', () => {
    expect(build(files).watchedKey('c.ts', 'e')).toBe('decl:n.ts#o');
    expect(build(written).watchedKey('c.ts', 'e')).toBe('decl:n.ts#o');
  });
  it('nor where a cycle of stars makes the walk go way by way', () => {
    const cyclic = {
      ...files,
      'top.ts': "export * from './l';\nexport * from './r';",
      'l.ts': "export { default as x } from './barrel';",
      'r.ts': "export * from './top';",
      'c2.ts': "import { x } from './top';\nexport const f = () => x;",
    };
    expect(build(cyclic).watchedKey('c2.ts', 'x')).toBeUndefined();
    expect(build(cyclic).watchedKey('c.ts', 'v')).toBe('decl:n.ts#v');
  });
});

describe('suitesAround', () => {
  it('the headers of the suites a test registration stands in, outermost first', () => {
    const t = build({
      'a.spec.ts': [
        "import { describe, it } from 'vitest';",
        "describe.shuffle('s', () => {",
        "  describe('in', { retry: 1 }, () => {",
        "    it('a', () => {});",
        '  });',
        "  it('b', () => {});",
        '});',
        "it('c', () => {});",
        '',
      ].join('\n'),
    });
    const [a, b, c] = t.registered('a.spec.ts') as [string, string, string];
    const around = t.suitesAround('a.spec.ts', a);
    expect(around).toHaveLength(2);
    expect(around[0]).toContain('shuffle');
    expect(around[1]).toContain('retry');
    expect(t.suitesAround('a.spec.ts', b)).toEqual([around[0]]);
    expect(t.suitesAround('a.spec.ts', c)).toEqual([]);
    expect(t.suitesAround('a.spec.ts', 'nothing')).toEqual([]);
    expect(t.suitesAround('none.spec.ts', a)).toEqual([]);
  });
});

describe('a mock with no factory loads a __mocks__ file', () => {
  const V = "import { vi } from 'vitest';\n";
  const spec = (mock: string) =>
    `${V}import { v } from './a';\n${mock}\ntest('t', () => expect(v).toBe(1));`;
  const lines = (t: Tree, roots: string[]) =>
    t
      .loadProgram(roots)
      .text.split('\n')
      .map((l) => JSON.parse(l) as string[]);
  const mockLines = (t: Tree, roots = ['m.spec.ts']) =>
    lines(t, roots)
      .filter((l) => l[0] === 'mock')
      .map((l) => l[1]);

  it('a __mocks__ file of a local file, with the same name and extension: its exports are in the load program', () => {
    const files = {
      'm.spec.ts': spec("vi.mock('./a');"),
      'a.ts': 'export const v = 0;',
      '__mocks__/a.ts': 'export const v = 1;',
    };
    const t = build(files);
    expect(t.loadProgram(['m.spec.ts']).modules).toEqual([
      'm.spec.ts',
      'a.ts',
      '__mocks__/a.ts',
    ]);
    expect(mockLines(t)).toEqual(['__mocks__/a.ts']);
    const v2 = build({ ...files, '__mocks__/a.ts': 'export const v = 2;' });
    expect(v2.loadProgram(['m.spec.ts']).text).not.toBe(
      t.loadProgram(['m.spec.ts']).text,
    );
    const real = build({ ...files, 'a.ts': 'export const v = 5;' });
    expect(real.loadProgram(['m.spec.ts']).modules).toContain('a.ts');
    expect(t.alwaysFile('m.spec.ts')).toBe(false);
  });

  it('a file that appears or goes changes the load program by itself', () => {
    const files = {
      'm.spec.ts': spec("vi.mock('./a');"),
      'a.ts': 'export const v = 0;',
    };
    const before = build(files);
    expect(mockLines(before)).toEqual([]);
    const after = build({ ...files, '__mocks__/a.ts': 'export const v = 1;' });
    expect(mockLines(after)).toEqual(['__mocks__/a.ts']);
    expect(after.loadProgram(['m.spec.ts']).text).not.toBe(
      before.loadProgram(['m.spec.ts']).text,
    );
  });

  it('another extension beside a local file is not looked at; a factory loads none', () => {
    expect(
      mockLines(
        build({
          'm.spec.ts': spec("vi.mock('./a');"),
          'a.ts': 'export const v = 0;',
          '__mocks__/a.js': 'export const v = 1;',
        }),
      ),
    ).toEqual([]);
    const factory = build({
      'm.spec.ts': spec("vi.mock('./a', () => ({ v: 1 }));"),
      'a.ts': 'export const v = 0;',
      '__mocks__/a.ts': 'export const v = 1;',
    });
    expect(mockLines(factory)).toEqual([]);
    expect(factory.loadProgram(['m.spec.ts']).modules).toContain('a.ts');
    const options = build({
      'm.spec.ts': spec("vi.mock('./a', { spy: true });"),
      'a.ts': 'export const v = 0;',
      '__mocks__/a.ts': 'export const v = 1;',
    });
    expect(mockLines(options)).toEqual(['__mocks__/a.ts']);
  });

  it('a package, a scope, a folder, a builtin and an import that does not resolve: under the root, any extension', () => {
    const files = {
      'm.spec.ts': `${V}vi.mock('fakepkg');\nvi.mock('@sc/pkg');\nvi.mock('folder');\nvi.mock('node:fs');\nvi.mock('./nope');\ntest('t', () => {});`,
      '__mocks__/fakepkg.ts': 'export const p = 1;',
      '__mocks__/@sc/pkg.js': 'export const p = 1;',
      '__mocks__/folder/index.ts': 'export const p = 1;',
      '__mocks__/fs.ts': 'export const p = 1;',
      '__mocks__/nope.ts': 'export const p = 1;',
      '__mocks__/other.ts': 'export const p = 1;',
    };
    expect(mockLines(build(files)).sort()).toEqual([
      '__mocks__/@sc/pkg.js',
      '__mocks__/fakepkg.ts',
      '__mocks__/folder/index.ts',
      '__mocks__/fs.ts',
      '__mocks__/nope.ts',
    ]);
  });

  it('a mock file that is no module of the tree makes the file run whole', () => {
    const t = build(
      {
        'm.spec.ts': `${V}vi.mock('data');\ntest('t', () => {});`,
      },
      { listing: ['m.spec.ts', '__mocks__/data.json'] },
    );
    expect(t.alwaysFile('m.spec.ts')).toBe(true);
  });

  it('a mock in a helper or a setup file applies to the whole spec file', () => {
    const files = {
      'm.spec.ts': `import { v } from './a';\nimport './helper';\ntest('t', () => {});`,
      'helper.ts': `${V}vi.mock('./a');`,
      'o.spec.ts': "import { v } from './a';\ntest('t', () => {});",
      'setup.ts': `${V}vi.mock('./b');`,
      'a.ts': 'export const v = 0;',
      'b.ts': 'export const w = 0;',
      '__mocks__/a.ts': 'export const v = 1;',
      '__mocks__/b.ts': 'export const w = 1;',
    };
    const t = build(files, { setup: ['setup.ts'] });
    expect(mockLines(t, ['setup.ts', 'm.spec.ts'])).toEqual([
      '__mocks__/b.ts',
      '__mocks__/a.ts',
    ]);
    expect(mockLines(t, ['setup.ts', 'o.spec.ts'])).toEqual(['__mocks__/b.ts']);
  });

  it('vi.doMock, and a mock whose target is no literal: a spec file that can reach one runs whole', () => {
    const files = {
      'd.spec.ts': `${V}import './late';\ntest('t', () => {});`,
      'late.ts': `${V}vi.doMock('./a');`,
      'u.spec.ts': `${V}const p = './a';\nvi.mock(p);\ntest('t', () => {});`,
      'y.spec.ts': "test('t', async () => { await import('./late'); });",
      'o.spec.ts': "import { v } from './a';\ntest('t', () => {});",
      'a.ts': 'export const v = 0;',
    };
    const t = build(files);
    expect(t.alwaysFile('d.spec.ts')).toBe(true);
    expect(t.alwaysFile('u.spec.ts')).toBe(true);
    expect(t.alwaysFile('y.spec.ts')).toBe(true);
    expect(t.alwaysFile('o.spec.ts')).toBe(false);
    const setup = build(
      { ...files, 'setup.ts': `${V}vi.doMock('./a');` },
      { setup: ['setup.ts'] },
    );
    expect(setup.alwaysFile('o.spec.ts')).toBe(true);
  });
});

describe('a file a plugin read while transforming a module', () => {
  it('is an import of that module that is not source, and none of the module’s own', () => {
    const p = project({
      'r.spec.ts': "import { v } from './a';\ntest('t', () => {});",
      'a.ts': "import { w } from './b';\nexport const v = w;",
      'b.ts': 'export const w = 1;',
    });
    const side = (hash: string) => {
      p.reads = new Map([['a.ts', ['side.txt']]]);
      p.resolve.set('a.ts\nside.txt', {
        k: 'other',
        path: 'side.txt',
        query: '',
        hash,
      });
      return tree(p);
    };
    const one = side('h1');
    expect(one.loadProgram(['r.spec.ts']).text).toContain(
      JSON.stringify(['other', `${READ}side.txt`, 'h1']),
    );
    expect(side('h2').loadProgram(['r.spec.ts']).text).not.toBe(
      one.loadProgram(['r.spec.ts']).text,
    );
    expect([...one.expected('a.ts')]).toEqual(['b.ts']);
    expect([...one.expected('r.spec.ts')]).toEqual(['a.ts']);
  });

  it('is followed from an import that is not source to the end: a css file that imports one that imports another', () => {
    const p = project({
      'r.spec.ts': "import s from './a.json';\ntest('t', () => {});",
    });
    const other = (path: string, hash: string): Target => ({
      k: 'other',
      path,
      query: '',
      hash,
    });
    const program = (c: string) => {
      p.reads = new Map([
        ['a.json', ['b.css']],
        [`${READ}b.css`, ['c.css']],
      ]);
      p.resolve.set('a.json\nb.css', other('b.css', 'hb'));
      p.resolve.set(`${READ}b.css\nc.css`, other('c.css', c));
      return tree(p).loadProgram(['r.spec.ts']).text;
    };
    const one = program('hc1');
    expect(one.split('\n').filter((l) => l.startsWith('["other"'))).toEqual([
      JSON.stringify(['other', 'a.json', 'h']),
      JSON.stringify(['other', `${READ}b.css`, 'hb']),
      JSON.stringify(['other', `${READ}c.css`, 'hc1']),
    ]);
    expect(program('hc2')).not.toBe(one);
  });

  it('leaves the module of that path a module for every other importer, whichever program is built first', () => {
    const files = {
      'a.spec.ts': "import './dep';\ntest('t', () => {});",
      'b.spec.ts': "test('t', () => {});",
      'dep.ts': "import './deeper';\nexport const k = 1;",
      'deeper.ts': '(globalThis as any).flag = 2;\nexport const w = 1;',
    };
    const built = (first: 'a.spec.ts' | 'b.spec.ts') => {
      const p = project(files);
      p.reads = new Map([['b.spec.ts', ['dep.ts']]]);
      p.resolve.set('b.spec.ts\ndep.ts', {
        k: 'other',
        path: 'dep.ts',
        query: '',
        hash: 'hd',
      });
      const t = tree(p);
      t.loadProgram([first]);
      return t.loadProgram(['a.spec.ts']);
    };
    const aFirst = built('a.spec.ts');
    const bFirst = built('b.spec.ts');
    expect(bFirst.text).toBe(aFirst.text);
    expect(bFirst.modules).toEqual(['a.spec.ts', 'dep.ts', 'deeper.ts']);
  });
});

describe("a property written through a namespace's member", () => {
  const files = {
    's.ts':
      'export const box = { x: 0 };\nexport const other = { y: 0 };\nexport default box;',
    'w.ts': "import * as ns from './s';\nns.box.x = 1;",
    'r.ts':
      "import { box, other } from './s';\nimport * as n from './s';\nbox.x;\nother.y;\nn.box.x;",
    'd.ts': "import * as ns from './s';\nns.default.x = 1;",
    'no.ts': "import * as ns from './s';\nns.gone.x = 1;",
  };
  const only = (...keep: (keyof typeof files)[]) =>
    build(
      Object.fromEntries(
        Object.entries(files).filter(
          ([k]) => k === 's.ts' || k === 'r.ts' || keep.includes(k as never),
        ),
      ),
    );

  it("watches the binding the member is, not the module's object", () => {
    const t = only('w.ts');
    expect([...t.watchedSet()]).toEqual(['decl:s.ts#box']);
    expect(t.watchedKey('r.ts', 'box')).toBe('decl:s.ts#box');
    expect(t.watchedKey('r.ts', 'n.box')).toBe('decl:s.ts#box');
    expect(t.watchedKey('r.ts', 'other')).toBeUndefined();
    expect(t.watchedKey('r.ts', 'n')).toBeUndefined();
  });

  it("the namespace's default is the binding of the default export", () => {
    expect([...only('d.ts').watchedSet()]).toEqual(['decl:s.ts#default']);
  });

  it("a member that is no export is the module's object, as a write through the namespace alone is", () => {
    expect([...only('no.ts').watchedSet()]).toEqual(['decl:s.ts#*']);
  });
});
