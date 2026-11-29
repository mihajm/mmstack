import { SourceMap } from 'node:module';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { instrument, instrumentCounted, writtenNames } from './instrument';
import { parse } from './parse';
import { scope } from './scope';
import { knownGlobals } from './forms';
import { specifiers, summarize } from './summary';
import { NATIVE_FACTS } from './facts.support';
import { SOURCE_FACTS, tree, type Project } from './tree';
import { insertions, type Insertion } from './sourcemap';

const pos = (src: string, needle: string, nth = 0): number => {
  let i = -1;
  for (let k = 0; k <= nth; k++) {
    i = src.indexOf(needle, i + 1);
    if (i < 0) throw new Error(`no ${needle} in ${src}`);
  }
  return i;
};
const h = (n: number) => `globalThis.__alibi_h("a.ts:${n}")`;
const a = (name: string, bits: number, key = `a.ts#${name}`) =>
  `globalThis.__alibi_a("${key}", ${bits});`;
const g = (name: string, bits: number) =>
  `globalThis.__alibi_a("a.ts#${name}", ${bits}), `;

function checkMap(
  src: string,
  edits: Insertion[],
  code: string,
  map: object,
  path: string,
) {
  const plain = insertions(src, edits);
  expect(code).toBe(plain.code);
  expect(map).toEqual({
    ...plain.map,
    sources: [path],
    sourcesContent: [src],
  });
  const consumer = new SourceMap({
    file: '',
    sourceRoot: '',
    ...plain.map,
    sourcesContent: [src],
  });
  const lineOf = (text: string, offset: number) => {
    const before = text.slice(0, offset).split('\n');
    return [before.length - 1, before.at(-1)?.length ?? 0];
  };
  for (let i = 0; i < src.length; i++) {
    const g =
      i + edits.filter(([o]) => o <= i).reduce((s, [, x]) => s + x.length, 0);
    const [line, column] = lineOf(code, g);
    const entry = consumer.findEntry(line ?? 0, column ?? 0);
    expect(
      'originalLine' in entry ? [entry.originalLine, entry.originalColumn] : [],
    ).toEqual(lineOf(src, i));
  }
}

function run(src: string, names: string[] = [], spec = false, path = 'a.ts') {
  const parsed = parse(path, src);
  if (parsed === undefined) throw new Error(`does not parse: ${src}`);
  const { result, edits } = instrumentCounted(
    parsed,
    'a.ts',
    (n) => (names.includes(n) ? `a.ts#${n}` : undefined),
    { spec },
  );
  if (result) {
    checkMap(src, edits, result.code, result.map, path);
    expect(parse(path, result.code), result.code).toBeDefined();
  }
  return result;
}
const code = (src: string, names?: string[], spec = false, path = 'a.ts') =>
  run(src, names, spec, path)?.code;

describe('function markers', () => {
  it('puts the marker first in a block body, keyed by the start of the function', () => {
    const src = 'const a = 1;\nfunction f() { return 1; }';
    const f = pos(src, 'function');
    expect(code(src)).toBe(`const a = 1;\nfunction f() {${h(f)}; return 1; }`);
    expect(run(src)?.functions).toEqual([f]);
  });

  it('puts it after a directive prologue, joining a directive written without its semicolon', () => {
    expect(code("function f() { 'use strict'; 'x'; return 1; }")).toBe(
      `function f() { 'use strict'; 'x';${h(0)}; return 1; }`,
    );
    expect(code("function f() {\n  'use strict'\n  return 1\n}")).toBe(
      `function f() {\n  'use strict';${h(0)};\n  return 1\n}`,
    );
  });

  it('puts it before super in a constructor, with parameter properties left as written', () => {
    const src =
      'class A extends B { constructor(public p: number) { super(); } }';
    const c = pos(src, '(public');
    expect(code(src)).toBe(
      `class A extends B { constructor(public p: number) {${h(c)}; super(); } }`,
    );
  });

  it('wraps an expression body', () => {
    const src =
      'const f = (a: number) => a * 2;\nconst g = () => ({ k: 1 }) satisfies object;\nconst o = () => ({ k: 1 });';
    const f = pos(src, '(a');
    const g = pos(src, '()');
    const o = pos(src, '()', 1);
    expect(code(src)).toBe(
      `const f = (a: number) => (${h(f)}, (a * 2));\nconst g = () => (${h(g)}, (({ k: 1 }) satisfies object));\nconst o = () => ((${h(o)}, ({ k: 1 })));`,
    );
  });

  it('wraps every parameter default, nested patterns included', () => {
    const src = 'function f(a = 1, { b = 2, c: [d = 3] } = {}, ...[e = 4]) {}';
    expect(code(src)).toBe(
      `function f(a = (${h(0)}, 1), { b = (${h(0)}, 2), c: [d = (${h(0)}, 3)] } = {}, ...[e = (${h(0)}, 4)]) {${h(0)};}`,
    );
    const pp = 'class P { constructor(private a: number, public b = 2) {} }';
    const c = pos(pp, '(private');
    expect(code(pp)).toBe(
      `class P { constructor(private a: number, public b = (${h(c)}, 2)) {${h(c)};} }`,
    );
  });

  it('leaves a default that is an anonymous function or class unwrapped, a named one wrapped', () => {
    const src =
      'function f(cb = () => 1, K = class {}, g = function () {}, as = (() => 2) as unknown, n = function named() {}, C = class N {}) {}';
    const cb = pos(src, '() => 1');
    const as = pos(src, '() => 2');
    const g = pos(src, 'function ()');
    const n = pos(src, 'function named');
    expect(code(src)).toBe(
      `function f(cb = () => (${h(cb)}, (1)), K = class {}, g = function () {${h(g)};}, as = (() => (${h(as)}, (2))) as unknown, n = (${h(0)}, function named() {${h(n)};}), C = (${h(0)}, class N {})) {${h(0)};}`,
    );
  });

  it('leaves a default whose target is a pattern unwrapped', () => {
    expect(code('function f([a] = [], { b } = {}, c = 1) {}')).toBe(
      `function f([a] = [], { b } = {}, c = (${h(0)}, 1)) {${h(0)};}`,
    );
  });

  it('puts nothing into the parameter list of a function vitest may read as text', () => {
    const call = "it('t', (a = 1, b = () => 2) => { return a; });";
    const arrow = pos(call, '(a');
    expect(code(call)).toBe(
      `it('t', (a = 1, b = () => 2) => {${h(arrow)}; return a; });`,
    );
    expect(run(call)?.functions).toEqual([arrow]);
    const object =
      'const o = { m(a = 1) {}, p: (a = 1) => a, get g() { return 1; } };';
    expect(code(object)).toBe(
      `const o = { m(a = 1) {${h(pos(object, '(a'))};}, p: (a = 1) => (${h(pos(object, '(a', 1))}, (a)), get g() {${h(pos(object, '() {'))}; return 1; } };`,
    );
    const first =
      'let x = 1;\nfunction f(this: unknown, { a = x }: { a?: number }, b = x) {}';
    const f = pos(first, 'function');
    expect(code(first, ['x'])).toBe(
      `let x = 1;\nfunction f(this: unknown, { a = x }: { a?: number }, b = x) {${h(f)};${a('x', 1)}}`,
    );
    const defaulted =
      'const fx = async ({ db = 1 }: any = {}, use: any) => use(db);';
    const fx = pos(defaulted, 'async');
    expect(code(defaulted)).toBe(
      `const fx = async ({ db = 1 }: any = {}, use: any) => (${h(fx)}, (use(db)));`,
    );
  });

  it('marks a generator and an async function the same way', () => {
    expect(code('function* g(a = 1) { yield a; }')).toBe(
      `function* g(a = (${h(0)}, 1)) {${h(0)}; yield a; }`,
    );
    expect(code('const f = async () => 1;')).toBe(
      `const f = async () => (${h(10)}, (1));`,
    );
  });

  it('gives nothing to a static block, a field initializer, an overload or a function with no body', () => {
    expect(
      run(
        'class A { f = g(); static s = g(); static { g(); } }\nfunction o(a: string): void;\ndeclare function d(a?: number): void;\nabstract class B { abstract m(): void; }',
      ),
    ).toBeUndefined();
    expect(
      instrument(parse('a.ts', 'const a = 1;')!, 'a.ts', () => 'k', {
        spec: false,
      }),
    ).toBeUndefined();
  });
});

describe('marks on watched bindings', () => {
  const head = 'let x: any = 1, y: any, dec: any;\n';
  const marked = (body: string, names = ['x']) =>
    code(head + body, names)?.slice(head.length);

  it('puts one call in front of a statement for each binding it touches, and nothing into the statement', () => {
    expect(marked('const v = x.a.b(c);')).toBe(
      `${a('x', 1)}const v = x.a.b(c);`,
    );
    expect(marked('f(y, x, y);', ['x', 'y'])).toBe(
      `${a('y', 1)}${a('x', 1)}f(y, x, y);`,
    );
    expect(marked('const o = { x };\nexport default x;')).toBe(
      `${a('x', 1)}const o = { x };\n${a('x', 1)}export default x;`,
    );
  });

  it('marks the statement `name = expr;` with bit 2 after it, written with or without its semicolon', () => {
    expect(marked('x = e;\nx = f()\ng();\n(x = 1);')).toBe(
      `x = e;${a('x', 2)}\nx = f();${a('x', 2)}\ng();\n(x = 1);${a('x', 2)}`,
    );
    expect(marked('x = 1;y = 2;', ['x', 'y'])).toBe(
      `x = 1;${a('x', 2)}y = 2;${a('y', 2)}`,
    );
    expect(marked('x = 1\n;[y].map(f)', ['x', 'y'])).toBe(
      `x = 1\n;${a('x', 2)}${a('y', 1)}[y].map(f)`,
    );
  });

  it('marks it in a block, a case, a static block and an async body; a read on the right side stays in front', () => {
    expect(
      marked(
        'switch (c) { case 1: x = e; }\nclass K { static { x = e; } }\n{ x = x + 1; }',
      ),
    ).toBe(
      `switch (c) { case 1: x = e;${a('x', 2)} }\nclass K { static { x = e;${a('x', 2)} } }\n{ ${a('x', 1)}x = x + 1;${a('x', 2)} }`,
    );
    const body = 'async function f() { x = await g(); }';
    expect(marked(body)).toBe(
      `async function f() {${h(pos(head + body, 'async'))}; x = await g();${a('x', 2)} }`,
    );
  });

  it('hands the assignment of an arrow expression body through the mark, which gives its value back', () => {
    const body = 'const f = () => x = e;\nconst k = () => (x = x.a);';
    const src = head + body;
    expect(marked(body)).toBe(
      `const f = () => (${h(pos(src, '()'))}, (globalThis.__alibi_a("a.ts#x", 2, x = e)));\nconst k = () => ((${h(pos(src, '()', 1))}, ${g('x', 1)}(globalThis.__alibi_a("a.ts#x", 2, x = x.a))));`,
    );
  });

  it('marks every other write by name as a read and a write, in front of its statement', () => {
    expect(
      marked(
        'x += 1;\nx ||= 2;\nx &&= 2;\nx ??= 2;\nx++;\n--x;\n[x, o.p] = arr;\n({ x } = o);\n({ a: x = 1 } = o);\nfor (x of xs) {}\nfor (x in o) {}\nfor (x = 0; c; ) {}',
      ),
    ).toBe(
      `${a('x', 3)}x += 1;\n${a('x', 3)}x ||= 2;\n${a('x', 3)}x &&= 2;\n${a('x', 3)}x ??= 2;\n${a('x', 3)}x++;\n${a('x', 3)}--x;\n${a('x', 3)}[x, o.p] = arr;\n${a('x', 3)}({ x } = o);\n${a('x', 3)}({ a: x = 1 } = o);\n${a('x', 3)}for (x of xs) {}\n${a('x', 3)}for (x in o) {}\n${a('x', 3)}for (x = 0; c; ) {}`,
    );
    expect(
      marked(
        'c && (x = 5);\nc ? 0 : (x = 5);\nf(x = 1);\nx = y = f();\ny = x = f();\nv = (x = 1, 2);\n(x as any) = 1;\nx! = 1;',
        ['x', 'y'],
      ),
    ).toBe(
      `${a('x', 3)}c && (x = 5);\n${a('x', 3)}c ? 0 : (x = 5);\n${a('x', 3)}f(x = 1);\n${a('y', 3)}x = y = f();${a('x', 2)}\n${a('x', 3)}y = x = f();${a('y', 2)}\n${a('x', 3)}v = (x = 1, 2);\n${a('x', 3)}(x as any) = 1;\n${a('x', 3)}x! = 1;`,
    );
  });

  it('marks a write inside a statement that is no expression statement in a list as a read and a write', () => {
    const body =
      'function r() { return x = 1; }\nif (c) x = 1;\nlbl: x = 1;\nexport default x = 1;\nconst t = () => { throw (x = 1); };\nconst u = () => c && (x = 1);';
    const src = head + body;
    expect(marked(body)).toBe(
      `function r() {${h(pos(src, 'function'))}; ${a('x', 3)}return x = 1; }\n${a('x', 3)}if (c) x = 1;\n${a('x', 3)}lbl: x = 1;\n${a('x', 3)}export default x = 1;\nconst t = () => {${h(pos(src, '() => {'))}; ${a('x', 3)}throw (x = 1); };\nconst u = () => (${h(pos(src, '() => c'))}, ${g('x', 3)}(c && (x = 1)));`,
    );
  });

  it('marks a property write or a delete through the binding with bit 4', () => {
    expect(
      marked(
        'x.a.b = v;\ndelete x.a;\nx.a++;\nx[k] = v;\n(x as any).a = 1;\n[x.a] = arr;',
      ),
    ).toBe(
      `${a('x', 4)}x.a.b = v;\n${a('x', 4)}delete x.a;\n${a('x', 4)}x.a++;\n${a('x', 4)}x[k] = v;\n${a('x', 4)}(x as any).a = 1;\n${a('x', 4)}[x.a] = arr;`,
    );
  });

  it('joins what one statement does to one binding into one call', () => {
    expect(marked('x.a = x.b;\nx += x;')).toBe(
      `${a('x', 5)}x.a = x.b;\n${a('x', 3)}x += x;`,
    );
    expect(marked('[x, y] = [y, x];\n[x, y] = arr;', ['x', 'y'])).toBe(
      `${a('x', 3)}${a('y', 3)}[x, y] = [y, x];\n${a('x', 3)}${a('y', 3)}[x, y] = arr;`,
    );
  });

  it('marks a read of a JSX element name', () => {
    expect(
      code(
        'let X: any, y: any;\nconst e = <X a={y} />;',
        ['X', 'y'],
        false,
        'a.tsx',
      ),
    ).toBe(
      `let X: any, y: any;\n${a('X', 1)}${a('y', 1)}const e = <X a={y} />;`,
    );
  });

  it('marks a reference inside a function at the statement of that function that holds it', () => {
    const body = 'function f() { return x; }';
    expect(marked(body)).toBe(
      `function f() {${h(pos(head + body, 'function'))}; ${a('x', 1)}return x; }`,
    );
  });

  it('passes the marks of a statement that is not in a list to the statement that is', () => {
    expect(
      marked('if (c) x.m();\nelse if (d) x = 1;\nfor (;;) x++;\nlbl: x.m();'),
    ).toBe(
      `${a('x', 3)}if (c) x.m();\nelse if (d) x = 1;\n${a('x', 3)}for (;;) x++;\n${a('x', 1)}lbl: x.m();`,
    );
  });

  it('takes the marks of an expression body and of a default into their marker group', () => {
    const body = 'const f = () => x.a;\nfunction d(p = x) {}';
    const src = head + body;
    expect(marked(body)).toBe(
      `const f = () => (${h(pos(src, '()'))}, ${g('x', 1)}(x.a));\nfunction d(p = (${h(pos(src, 'function'))}, ${g('x', 1)}x)) {${h(pos(src, 'function'))};}`,
    );
  });

  it('marks a read in a default that may not be marked at the start of the body', () => {
    const body = "function f([p] = x) {}\nit('t', ({ q = x }) => {});";
    const src = head + body;
    expect(marked(body)).toBe(
      `function f([p] = x) {${h(pos(src, 'function'))};${a('x', 1)}}\nit('t', ({ q = x }) => {${h(pos(src, '({'))};${a('x', 1)}});`,
    );
  });

  it('passes a read in a default of a function nested in a parameter list vitest may read to the body of the outer function', () => {
    const body = "it('t', (a = function (b = x) {}) => {});";
    const src = head + body;
    expect(marked(body)).toBe(
      `it('t', (a = function (b = x) {}) => {${h(pos(src, '(a'))};${a('x', 1)}});`,
    );
  });

  it('wraps an instance field initializer, and gives what a class evaluates when it is defined to its statement', () => {
    const body = 'class C { f = x.a; g = () => x; static s = x.b; }';
    const src = head + body;
    expect(marked(body)).toBe(
      `${a('x', 1)}class C { f = (${g('x', 1)}x.a); g = () => (${h(pos(src, '()'))}, ${g('x', 1)}(x)); static s = x.b; }`,
    );
    const decorated = '@dec class D extends x { [y] = 1; m(@dec p: any) {} }';
    const src2 = head + decorated;
    expect(marked(decorated, ['x', 'y', 'dec'])).toBe(
      `${a('dec', 1)}${a('x', 1)}${a('y', 1)}@dec class D extends x { [y] = 1; m(@dec p: any) {${h(pos(src2, '(@dec'))};} }`,
    );
    expect(marked('@dec export class E {}', ['dec'])).toBe(
      `${a('dec', 1)}@dec export class E {}`,
    );
  });

  it('puts the marks of an anonymous class in a field initializer or a default into a first static block', () => {
    const body =
      'class C { k = class extends y { static s = x; [x] = 1; }; }\nfunction d(K = class { static t = x; }) {}\nconst e = class { static u = x; };';
    const src = head + body;
    expect(marked(body, ['x', 'y'])).toBe(
      `class C { k = class extends y {static { ${a('y', 1)}${a('x', 1)} } static s = x; [x] = 1; }; }\nfunction d(K = class {static { ${a('x', 1)} } static t = x; }) {${h(pos(src, 'function'))};}\n${a('x', 1)}const e = class { static u = x; };`,
    );
  });

  it('marks only names that resolve to a watched binding', () => {
    expect(
      marked('typeof zz;\nexport { x };\nfunction f(x: number) { return x; }', [
        'x',
        'zz',
      ]),
    ).toBe(
      `typeof zz;\nexport { x };\nfunction f(x: number) {${h(pos(head + 'typeof zz;\nexport { x };\nfunction f', 'function'))}; return x; }`,
    );
    expect(code("import { y } from './d';\ny.m();", ['y'])).toBe(
      `import { y } from './d';\n${a('y', 1)}y.m();`,
    );
  });

  it('leaves a line without its semicolon working: a mark starts with a name', () => {
    expect(marked('foo()\nx.m()')).toBe(`foo()\n${a('x', 1)}x.m()`);
  });
});

describe('bindings of callback bodies in a spec file', () => {
  const suite =
    "describe('s', () => {\n  let fixture: any;\n  let local = 0;\n  local = 1;\n  beforeEach(() => { fixture = make(); });\n  it('reads', () => { expect(fixture.v).toBe(local); });\n  it('writes', () => { fixture.v = 2; });\n});";
  const k = `a.ts:${pos(suite, 'fixture')}`;

  it('watches a name declared in the body of a callback in place and referred to in a function nested there', () => {
    const fns = [
      pos(suite, '() => {'),
      pos(suite, '() => {', 1),
      pos(suite, '() => {', 2),
      pos(suite, '() => {', 3),
    ];
    const l = `a.ts:${pos(suite, 'local')}`;
    expect(code(suite, [], true)).toBe(
      `describe('s', () => {${h(fns[0] ?? 0)};\n  let fixture: any;\n  let local = 0;\n  local = 1;${a('', 2, l)}\n  beforeEach(() => {${h(fns[1] ?? 0)}; fixture = make();${a('', 2, k)} });\n  it('reads', () => {${h(fns[2] ?? 0)}; ${a('', 1, k)}${a('', 1, l)}expect(fixture.v).toBe(local); });\n  it('writes', () => {${h(fns[3] ?? 0)}; ${a('', 4, k)}fixture.v = 2; });\n});`,
    );
  });

  it('watches a name only read in a nested function, and the forms a fixture is written in', () => {
    const src =
      "describe('s', () => {\n  let seen = 1;\n  let f: any;\n  beforeEach(() => (f = make()));\n  beforeEach(async () => { f = await make(); });\n  it('r', () => { expect([seen, f]).toBeDefined(); });\n});";
    const ks = `a.ts:${pos(src, 'seen')}`;
    const kf = `a.ts:${pos(src, 'f:')}`;
    const fn = (n: number) => h(pos(src, '() ', n));
    expect(code(src, [], true)).toBe(
      `describe('s', () => {${fn(0)};\n  let seen = 1;\n  let f: any;\n  beforeEach(() => ((${fn(1)}, (globalThis.__alibi_a("${kf}", 2, f = make())))));\n  beforeEach(async () => {${h(pos(src, 'async'))}; f = await make();${a('', 2, kf)} });\n  it('r', () => {${fn(3)}; ${a('', 1, ks)}${a('', 1, kf)}expect([seen, f]).toBeDefined(); });\n});`,
    );
  });

  it('watches none of them outside a spec file, nor in a callback that is not written in place', () => {
    expect(code(suite, [], false)).not.toContain('__alibi_a');
    const named =
      "const body = () => { let z = 0; it('t', () => { z = 1; }); };\ndescribe('s', body);";
    expect(code(named, [], true)).not.toContain('__alibi_a');
  });
});

describe('dynamic import', () => {
  const D = (src: string, needle: string, specifier?: string) =>
    `globalThis.__alibi_d("a.ts:${pos(src, needle)}"${specifier === undefined ? '' : `, "${specifier}"`})(`;

  it('notes a dynamic import written in source in front of it, keyed by its start, and is handed its promise; a written-out specifier is named', () => {
    const src =
      "const a = import('./m');\nawait import(name);\nimport('./n').then(f);";
    expect(code(src)).toBe(
      `const a = ${D(src, "import('./m')", './m')}import('./m'));\nawait ${D(src, 'import(name)')}import(name));\n${D(src, "import('./n')", './n')}import('./n')).then(f);`,
    );
  });

  it('leaves the import() in its own function: await, yield, this and arguments stay what they were', () => {
    const src =
      'async function f() { return import(await x); }\nfunction* g() { return import(yield); }\nfunction h() { return import(this.p, arguments[0]); }';
    const out = code(src) ?? '';
    expect(out).toContain(`${D(src, 'import(await')}import(await x))`);
    expect(out).toContain(`${D(src, 'import(yield')}import(yield))`);
    expect(out).toContain(
      `${D(src, 'import(this')}import(this.p, arguments[0]))`,
    );
    expect(out).not.toContain('=>');
  });

  it('names a template literal with no part and a JSON import with attributes, not a template with a part', () => {
    const src =
      "import(`./t`);\nimport(`./t/${n}`);\nimport('./d.json', { with: { type: 'json' } });";
    expect(code(src)).toBe(
      [
        `${D(src, 'import(`./t`', './t')}import(\`./t\`));`,
        `${D(src, 'import(`./t/')}import(\`./t/\${n}\`));`,
        `${D(src, "import('./d.json'", './d.json')}import('./d.json', { with: { type: 'json' } }));`,
      ].join('\n'),
    );
  });

  it('writes the specifier as a JSON string: quotes, backslashes and escaped line breaks add no line', () => {
    const src =
      String.raw`import('./a"b\\c');` +
      '\n' +
      String.raw`import('x\ny\u2028z');`;
    const out = code(src) ?? '';
    expect(out.split('\n')[0]).toBe(
      String.raw`globalThis.__alibi_d("a.ts:0", "./a\"b\\c")(import('./a"b\\c'));`,
    );
    expect(out.split('\n')[1]).toBe(
      String.raw`globalThis.__alibi_d("a.ts:` +
        `${pos(src, "import('x")}` +
        String.raw`", "x\ny\u2028z")(import('x\ny\u2028z'));`,
    );
    expect(out.split(/\r\n|[\n\r\u2028\u2029]/).length).toBe(2);
  });

  it('leaves an import with a phase unwrapped', () => {
    expect(run("import.source('./w');")).toBeUndefined();
  });

  it('leaves static imports and import.meta alone', () => {
    expect(
      run(
        "import a from './a';\nexport * from './b';\nconst u = import.meta.url;",
      ),
    ).toBeUndefined();
  });

  it('leaves as written an import() vitest rewrites to its specifier: the first argument, alone or awaited, of vi.mock, vi.unmock, vi.doMock, vi.doUnmock', () => {
    for (const call of [
      "vi.mock(import('./x'), () => ({}));",
      "vi.mock(await import('./x'), () => ({}));",
      "vi.mock(import('./x') as any);",
      "vi.mock(await (import('./x') as any));",
      "vitest.mock(import('./x'));",
      "vi.unmock(import('./x'));",
      "vi.doMock(import('./x'), () => ({}));",
      "vi.doUnmock(import('./x'));",
      "it('t', () => { vi.doMock(import('./x')); });",
    ]) {
      const src = `import { vi, vitest, it } from 'vitest';\n${call}`;
      expect(code(src) ?? src, call).not.toContain('__alibi_d');
    }
  });

  it('marks an import() vitest hands over as a value: another argument, another call, a renamed vi, or a file the hoisting does not look at', () => {
    for (const call of [
      "vi.mock('./x', () => import('./y'));",
      "vi.mock('./x', import('./y') as any);",
      "vi.importActual(import('./x') as any);",
      "vi.importMock(import('./x') as any);",
      "vi.mock(f(import('./x')));",
      "vi.hoisted(() => import('./x'));",
      "v.mock(import('./x'));",
      "vi['mock'](import('./x'));",
      "vi?.mock(import('./x'));",
    ]) {
      const src = `import { vi, vi as v } from 'vitest';\n${call}`;
      expect(code(src) ?? src, call).toContain('__alibi_d');
    }
  });

  it('reads vi.mock by name as vitest does, once the file is one the hoisting looks at', () => {
    const src =
      "vi.mock('./a');\nvi?.mock(import('./x'));\nvi[mock](import('./y'));";
    expect(code(src) ?? src).not.toContain('__alibi_d');
  });
});

describe('counts', () => {
  it('counts insertions by kind, marks by bit, and defaults left unmarked by reason', () => {
    const src =
      "let x = 1;\nfunction f(a = 1, [b] = [], c = () => 1) { x = 2; x.p = 1; return x; }\nclass K { v = x; }\nit('t', (d = 1) => import('./m'));";
    const { counts } = instrumentCounted(
      parse('a.ts', src)!,
      'a.ts',
      (n) => (n === 'x' ? 'k' : undefined),
      { spec: false },
    );
    expect(counts).toEqual({
      body: 1,
      expressionBody: 2,
      defaults: 1,
      skipped: { 'read-as-text': 1, pattern: 1, anonymous: 1 },
      marks: 4,
      reads: 2,
      writes: 1,
      propertyWrites: 1,
      fields: 1,
      staticBlocks: 0,
      dynamicImports: 1,
    });
  });
});

describe('writtenNames', () => {
  const names = (src: string, path = 'a.ts') => {
    const parsed = parse(path, src)!;
    return writtenNames(parsed, scope(parsed));
  };

  it('lists the module-level names a file assigns or writes a property through, and the imports it writes through', () => {
    expect(
      names(
        [
          "import { a, b, c, d } from './m';",
          'let w = 1, x = 1, y = 1, z = 1, r = 1, s: any = {}, u: any = {};',
          'const v = { p: 1 };',
          'w = 2; x += 1; y++; [z] = [r];',
          'for (s.k of [1]) {}',
          'function f(r: number) { r = 2; }',
          'delete u.p; v.p = 2; a.p = 1; delete b.q; (c as any) = 1;',
          'export { r };',
          'd.read;',
        ].join('\n'),
      ),
    ).toEqual({
      own: ['s', 'u', 'v', 'w', 'x', 'y', 'z'],
      imports: ['a', 'b', 'c'],
      paths: [],
    });
  });

  it("keeps the static member path of a property write or a delete through an import's member", () => {
    expect(
      names(
        [
          "import * as ns from './m';",
          "import { box } from './m';",
          'declare const k: string;',
          'ns.box.x = 1; delete ns.gone.y; ns.default.x = 2; ns.a.b.c = 3;',
          "ns['q'].r = 4; ns[k].z = 5; ns.top = 6; box.p.q = 7; box.w = 8;",
          'ns.read.x; ns.call.f();',
        ].join('\n'),
      ),
    ).toEqual({
      own: [],
      imports: ['box', 'ns'],
      paths: ['box.p', 'ns.a.b', 'ns.box', 'ns.default', 'ns.gone', 'ns.q'],
    });
  });

  it('agrees with the marks: a name has a mark with bit 2 or 4 exactly when it is listed', () => {
    const spec = readFileSync(
      join(import.meta.dirname, 'instrument.behavior.spec.ts'),
      'utf8',
    );
    const program = parse('b.ts', spec)!.program as unknown as Record<
      string,
      unknown
    >;
    const files: [string, string][] = [];
    for (const s of program['body'] as any[]) {
      const e = s.expression;
      if (
        s.type !== 'ExpressionStatement' ||
        e?.type !== 'AssignmentExpression' ||
        e.left?.object?.name !== 'FILES'
      )
        continue;
      const lines = e.right.callee.object.elements.map((l: any) => l.value);
      files.push([e.left.property.value, lines.join('\n')]);
    }
    const sources = files.filter(([p]) => p.endsWith('.ts'));
    expect(sources.length).toBeGreaterThan(10);
    let listed = 0;
    for (const [path, text] of sources) {
      const parsed = parse(path, text)!;
      const s = scope(parsed);
      const written = writtenNames(parsed, s);
      const result = instrument(parsed, path, (n) => `${path}#${n}`, {
        spec: path.endsWith('.spec.ts'),
      });
      const marked = new Set<string>();
      for (const m of (result?.code ?? '').matchAll(
        /__alibi_a\("[^"#]*#([^"]+)", (\d+)[,)]/g,
      ))
        if ((Number(m[2]) & 6) !== 0) marked.add(m[1] ?? '');
      expect([...marked].sort(), path).toEqual(
        [...written.own, ...written.imports].sort(),
      );
      listed += written.own.length + written.imports.length;
    }
    expect(listed).toBeGreaterThan(20);
  });
});

describe('writes through a module object, with the tree answering watched', () => {
  const OPTIONS = { known: knownGlobals(true), runnerGlobals: true };
  const projectOf = (
    files: Record<string, string>,
    facts: Project['facts'],
  ) => {
    const p: Project = {
      files: new Map(),
      resolve: new Map(),
      specs: [],
      setup: [],
      facts,
    };
    for (const [path, text] of Object.entries(files)) {
      const s = summarize(parse(path, text)!, OPTIONS);
      p.files.set(path, s);
      for (const spec of specifiers(s))
        p.resolve.set(
          `${path}\n${spec}`,
          spec.startsWith('./')
            ? { k: 'file', path: `${spec.slice(2)}.ts` }
            : { k: 'missing' },
        );
    }
    return p;
  };
  const files = {
    'm.ts': 'export let x = 1;\nx = 2;\nexport const y = 1;',
    'w.ts':
      "import * as ns from './m';\nns.z = 1;\nns.default = 2;\nns['z'] = 3;\ndelete ns.z;\nns.z++;\nns.x.p = 4;",
    'r.ts':
      "import * as other from './m';\nother.z;\nother.x;\nother.y;\nObject.keys(other);\nf(other);",
    'n.ts': "import * as q from './n2';\nq.k;\nObject.keys(q);",
    'n2.ts': 'export const k = 1;',
  };
  const marked = (facts: Project['facts'], path: string) => {
    const t = tree(projectOf(files, facts));
    return instrument(
      parse(path, files[path as keyof typeof files])!,
      path,
      (n) => t.watchedKey(path, n),
      { spec: false },
    )?.code;
  };
  const space = (bits: number) => a('', bits, 'decl:m.ts#*');
  const x = a('', 1, 'decl:m.ts#x');
  const xPut = a('', 4, 'decl:m.ts#x');

  it('marks a property put on or deleted from a namespace as a property write of the module object, and one through a member that is an export as a property write of that export', () => {
    expect(marked(SOURCE_FACTS, 'w.ts')).toBe(
      `import * as ns from './m';\n${space(4)}ns.z = 1;\n${space(4)}ns.default = 2;\n${space(4)}ns['z'] = 3;\n${space(4)}delete ns.z;\n${space(4)}ns.z++;\n${space(1)}${xPut}ns.x.p = 4;`,
    );
  });

  it('marks every other use of a namespace of that module as a read, and a member that is a written export as that export', () => {
    expect(marked(SOURCE_FACTS, 'r.ts')).toBe(
      `import * as other from './m';\n${space(1)}other.z;\n${space(1)}${x}other.x;\n${space(1)}other.y;\n${space(1)}Object.keys(other);\n${space(1)}f(other);`,
    );
  });

  it('leaves a namespace nobody writes through as written', () => {
    expect(marked(SOURCE_FACTS, 'n.ts')).toBeUndefined();
  });

  it('under bundled marks no module object, and still the export read through a namespace', () => {
    expect(marked(NATIVE_FACTS, 'w.ts')).toBe(
      `import * as ns from './m';\nns.z = 1;\nns.default = 2;\nns['z'] = 3;\ndelete ns.z;\nns.z++;\n${xPut}ns.x.p = 4;`,
    );
    expect(marked(NATIVE_FACTS, 'r.ts')).toBe(
      `import * as other from './m';\nother.z;\n${x}other.x;\nother.y;\nObject.keys(other);\nf(other);`,
    );
  });
});

describe('writes to a module object by a name with no getter and through namespaces in a row, with the tree answering watched', () => {
  const OPTIONS = { known: knownGlobals(true), runnerGlobals: true };
  const files = {
    'm.ts': 'export const x = 1;',
    'a.ts': "import { q } from './m';\nq = 1;\nq += 2;\nq;",
    'm2.ts': 'export const y = 0;\nexport let obj = { p: 0 };\nobj = { p: 1 };',
    'barrel.ts': "export * as space from './m2';",
    'b.ts':
      "import * as b from './barrel';\nb.space.z = 1;\nb.space.obj.p = 1;\nb.space.y;",
    'rd.ts':
      "import * as m from './m2';\nimport { w as zz } from './m2';\nm.z;\nzz;",
    'n2.ts': 'export const k = 1;',
    'quiet.ts': "import { nope } from './n2';\nnope;",
  };
  const marked = (facts: Project['facts'], path: keyof typeof files) => {
    const p: Project = {
      files: new Map(),
      resolve: new Map(),
      specs: [],
      setup: [],
      facts,
    };
    for (const [file, text] of Object.entries(files)) {
      const s = summarize(parse(file, text)!, OPTIONS);
      p.files.set(file, s);
      for (const spec of specifiers(s))
        p.resolve.set(`${file}\n${spec}`, {
          k: 'file',
          path: `${spec.slice(2)}.ts`,
        });
    }
    const t = tree(p);
    return instrument(
      parse(path, files[path])!,
      path,
      (n) => t.watchedKey(path, n),
      { spec: false },
    )?.code;
  };
  const m = (bits: number) => a('', bits, 'decl:m.ts#*');
  const m2 = (bits: number) => a('', bits, 'decl:m2.ts#*');
  const objPut = a('', 4, 'decl:m2.ts#obj');

  it('marks an assignment to an import with no getter as a property write of the module object, and a read as a read', () => {
    expect(marked(SOURCE_FACTS, 'a.ts')).toBe(
      `import { q } from './m';\n${m(4)}q = 1;\n${m(5)}q += 2;\n${m(1)}q;`,
    );
  });

  it('marks a write through two namespaces on the object of the last, and one through an export past them on that export, the namespaces before it read', () => {
    expect(marked(SOURCE_FACTS, 'b.ts')).toBe(
      `import * as b from './barrel';\n${m2(4)}b.space.z = 1;\n${m2(1)}${objPut}b.space.obj.p = 1;\n${m2(1)}b.space.y;`,
    );
  });

  it('marks a read through another namespace and an import with no getter as reads of that object', () => {
    expect(marked(SOURCE_FACTS, 'rd.ts')).toBe(
      `import * as m from './m2';\nimport { w as zz } from './m2';\n${m2(1)}m.z;\n${m2(1)}zz;`,
    );
  });

  it('leaves an import with no getter whose object nobody writes as written', () => {
    expect(marked(SOURCE_FACTS, 'quiet.ts')).toBeUndefined();
  });

  it('under bundled marks no module object, and still the export read through namespaces', () => {
    expect(marked(NATIVE_FACTS, 'a.ts')).toBeUndefined();
    expect(marked(NATIVE_FACTS, 'b.ts')).toBe(
      `import * as b from './barrel';\nb.space.z = 1;\n${objPut}b.space.obj.p = 1;\nb.space.y;`,
    );
  });
});
