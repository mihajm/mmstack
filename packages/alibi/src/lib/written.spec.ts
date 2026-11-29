import { parse } from './parse';
import { hash, writer, type Keep } from './written';

const WHOLE: Keep = { bodies: true };
const SHELL: Keep = { bodies: false };

/** Split off so that vitest does not read these docblocks as its own. */
const AT = '@';

function parsed(source: string, path = 'a.ts') {
  const result = parse(path, source);
  if (result === undefined) throw new Error(`does not parse: ${source}`);
  return result;
}

function writing(source: string, keep: Keep = WHOLE, path = 'a.ts') {
  const result = parsed(source, path);
  return writer(result).written(result.program, keep);
}

function expectSame(a: string, b: string, keep: Keep = WHOLE, path = 'a.ts') {
  expect(writing(a, keep, path)).toBe(writing(b, keep, path));
}

function expectDiffer(a: string, b: string, keep: Keep = WHOLE, path = 'a.ts') {
  expect(writing(a, keep, path)).not.toBe(writing(b, keep, path));
}

describe('hash', () => {
  it('is sha256 of the UTF-8 text, as hex', () => {
    expect(hash('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(hash('é')).toBe(
      '4a99557e4033c3539de2eb65472017cad5f9557f7a0625a09f1c3f6e2ba69c4c',
    );
  });
});

describe('the tree itself is written', () => {
  const canon = (node: object) => writer(parsed('')).canon(node, WHOLE);

  it('writes an object with its keys sorted and leaves an undefined field out', () => {
    expect(
      JSON.stringify(canon({ type: 'X', b: 1, a: 'a', c: undefined })),
    ).toBe('{"a":"a","b":{"n":"1"},"type":"X"}');
  });

  it('writes a number as text, a bigint as decimal text', () => {
    expect(canon({ type: 'X', v: -0 })).toEqual({ type: 'X', v: { n: '-0' } });
    expect(canon({ type: 'X', v: Infinity })).toEqual({
      type: 'X',
      v: { n: 'Infinity' },
    });
    expect(canon({ type: 'X', v: 255n })).toEqual({
      type: 'X',
      v: { b: '255' },
    });
  });

  it('keeps null, strings, booleans and the order of an array', () => {
    expect(canon({ type: 'X', v: [true, null, 'a', false] })).toEqual({
      type: 'X',
      v: [true, null, 'a', false],
    });
  });

  it('throws on any other kind of value', () => {
    expect(() => canon({ type: 'X', v: () => 1 })).toThrow(/kind function/);
    expect(() => canon({ type: 'X', v: Symbol('s') })).toThrow(/kind symbol/);
    expect(() => canon({ type: 'X', v: [undefined] })).toThrow(
      /kind undefined/,
    );
    expect(() => canon({ type: 'X', v: new Date(0) })).toThrow(/kind Date/);
  });

  it('writes a bigint literal from the source', () => {
    expect(writing('1n;')).toContain('{"b":"1"}');
  });

  it('tells apart what a printer once wrote alike', () => {
    expectDiffer("({ 'a: 1, b': c });", '({ a: 1, b: c });');
    expectDiffer('new (f())();', 'new f()();');
    expectDiffer('-0;', '0;');
    expectDiffer('x = -0;', 'x = 0;');
    expectDiffer('1;', "'1';");
    expectDiffer('1;', '1n;');
    expectDiffer("'1';", '1n;');
    expectDiffer('a?.b.c;', '(a?.b).c;');
    expectDiffer('1e999;', 'Infinity;');
    expectDiffer('void 0;', 'undefined;');
  });
});

describe('positions are left out', () => {
  it('writes the same tree laid out differently alike', () => {
    expectSame('f(a,b)', 'f(\n  a ,\n\n  b\n);');
    expectSame('if (a) { b() }', 'if(a){\n\tb();\n}');
  });

  it('keeps what the layout does not change', () => {
    expectDiffer('f(a, b);', 'f(b, a);');
    expectDiffer('a; b;', 'b; a;');
  });
});

describe('literals are written by value', () => {
  it('leaves out how a literal is spelled', () => {
    expectSame('x = 1000;', 'x = 1_000;');
    expectSame('x = 1000;', 'x = 0x3e8;');
    expectSame("x = 'a';", 'x = "a";');
    expectSame("x = 'A';", "x = '\\u0041';");
  });

  it('writes a regular expression from its pattern and flags', () => {
    expect(writing('/a+/g;')).toContain('"regex":{"flags":"g","pattern":"a+"}');
    expectDiffer('/a/g;', '/a/i;');
    expectDiffer('/a/;', '/b/;');
  });

  it('keeps a directive, the raw text of a template and the hashbang', () => {
    expectDiffer("'use strict';", "('use strict');");
    expectDiffer('String.raw`\\u0041`;', 'String.raw`A`;');
    expectDiffer('#!/usr/bin/env node\nf();', 'f();');
    expectDiffer('#!/usr/bin/env node\nf();', '#!/usr/bin/env bun\nf();');
  });

  it('keeps JSX text', () => {
    expectDiffer('x = <a>b</a>;', 'x = <a> b</a>;', WHOLE, 'a.tsx');
  });
});

describe('types are left out', () => {
  it('a: annotations and return types', () => {
    expectSame('let a: number = 1;', 'let a = 1;');
    expectSame('function f(a: A, ...r: R[]): B {}', 'function f(a, ...r) {}');
    expectSame(
      'const f = ({ a }: T, [b]: U): V => a;',
      'const f = ({ a }, [b]) => a;',
    );
    expectSame('class A { x: number = 1; }', 'class A { x = 1; }');
    expectDiffer('let a: number = 1;', 'let b: number = 1;');
  });

  it('b: type parameters and type arguments', () => {
    expectSame('f<T>(a);', 'f(a);');
    expectSame('new M<K, V>();', 'new M();');
    expectSame('function f<T>(a) {}', 'function f(a) {}');
    expectSame('class A<T> extends B<T> {}', 'class A extends B {}');
    expectSame('x = <T,>(a) => a;', 'x = (a) => a;');
    expectDiffer('f<T>(a);', 'g<T>(a);');
  });

  it('c: declarations that declare only types', () => {
    const typesOnly = [
      'interface I { a: number }',
      'type T = { a: number };',
      'declare function f(): void;',
      'function g(a: string): void;',
      'declare const c: number;',
      'declare class K {}',
      'declare enum E { A }',
      'declare module "m" {}',
      'declare global {}',
      'declare namespace N {}',
      "import type A from 'a';",
      "import type * as B from 'b';",
      "import type H = require('h');",
      'export type { D };',
      "export type * from 'x';",
      'export interface J {}',
      'export type U = number;',
      'export declare const d: number;',
      'export default interface I {}',
    ];
    for (const source of typesOnly)
      expectSame(`${source}\nexport { f };`, 'export { f };');
    expectSame(
      'function g(a: string): void;\nfunction g(a) {}',
      'function g(a) {}',
    );
    expectSame('namespace N { interface I {} }', 'namespace N {}');
  });

  it('c: keeps what declares a value', () => {
    expectDiffer("import A from 'a';\nf();", 'f();');
    expectDiffer('const c = 1;\nf();', 'f();');
    expectDiffer('export { D };\nf();', 'f();');
    expectDiffer("export * from 'x';\nf();", 'f();');
    expectDiffer("import H = require('h');\nf();", 'f();');
  });

  it('d: specifiers marked type, the declaration stays', () => {
    expectSame("import { type A, B } from 'a';", "import { B } from 'a';");
    expectDiffer("import { type A } from 'a';", "import {} from 'a';");
    expectSame('export { type E, F };', 'export { F };');
    expectDiffer("import { type A } from 'a';", '');
    expectDiffer("import { A, B } from 'a';", "import { B } from 'a';");
  });

  it('e: class members that are only types', () => {
    expectSame(
      [
        'abstract class A {',
        '  declare x: number;',
        '  [k: string]: unknown;',
        '  m(a: number): void;',
        '  m(a) {}',
        '  abstract n(): void;',
        '  abstract w: number;',
        '  abstract accessor z: number;',
        '}',
      ].join('\n'),
      'class A { m(a) {} }',
    );
    expectDiffer('class A { x; }', 'class A {}');
    expectDiffer('class A { m() {} }', 'class A {}');
  });

  it('f: an expression that only states a type is its expression', () => {
    expectSame('x as T;', 'x;');
    expectSame('x satisfies T;', 'x;');
    expectSame('<T>x;', 'x;');
    expectSame('x!;', 'x;');
    expectSame('f<T>;', 'f;');
    expectSame('(x as unknown as T).y!.z;', 'x.y.z;');
    expectDiffer('x as T;', 'y as T;');
  });

  it('g: flags and clauses only the type checker reads', () => {
    expectSame(
      'abstract class A implements B, C { private readonly x?: number = 1; protected override m?() {} y!: string; }',
      'class A { x = 1; m() {} y; }',
    );
    expectSame(
      'function f(this: X, a?: number, { b }?: Y) {}',
      'function f(a, { b }) {}',
    );
    expectSame('let x!: number;', 'let x;');
    expectDiffer('function f(a) {}', 'function f(a, b) {}');
    expectDiffer('a?.b;', 'a.b;');
    expectDiffer('a?.b?.c;', 'a?.b.c;');
    expectDiffer('a?.b?.();', 'a?.b();');
    expectDiffer('a?.();', 'a();');
  });

  it('keeps what looks like a type and is code', () => {
    expectDiffer('enum E { A }', '');
    expectDiffer('const enum E { A }', 'enum E { A }');
    expectDiffer('namespace N {}', '');
    expectDiffer(
      'class A { constructor(private x) {} }',
      'class A { constructor(x) {} }',
    );
    expectDiffer(
      'class A { constructor(private x) {} }',
      'class A { constructor(public x) {} }',
    );
    expectDiffer('@D class A {}', 'class A {}');
    expectDiffer("import x = require('x');", '');
    expectDiffer('export = x;', 'x;');
  });
});

describe('types a compiler reads are kept in a decorated class', () => {
  it('keeps the types of constructor parameters', () => {
    expectDiffer(
      '@D() class A { constructor(a: B) {} }',
      '@D() class A { constructor(a: C) {} }',
    );
    expectDiffer(
      '@D() class A { constructor(private a: B) {} }',
      '@D() class A { constructor(private a: C) {} }',
    );
    expectDiffer(
      '@D() class A { constructor(a: B = b) {} }',
      '@D() class A { constructor(a: C = b) {} }',
    );
    expectDiffer(
      'class A { constructor(@I() a: B) {} }',
      'class A { constructor(@I() a: C) {} }',
    );
    expectSame(
      'class A { constructor(a: B) {} }',
      'class A { constructor(a: C) {} }',
    );
  });

  it('keeps the types of a decorated member', () => {
    expectDiffer('class A { @P x: B; }', 'class A { @P x: C; }');
    expectDiffer('class A { @M() m(a: B) {} }', 'class A { @M() m(a: C) {} }');
    expectDiffer('class A { @M() m(): B {} }', 'class A { @M() m(): C {} }');
    expectSame(
      '@D() class A { x: B; m(a: B): B {} }',
      '@D() class A { x: C; m(a: C): C {} }',
    );
  });

  it('writes a kept type as it stands, without positions', () => {
    expectSame(
      '@D() class A { constructor(a: B<C>) {} }',
      '@D() class A {\n  constructor(a:   B< C >) {}\n}',
    );
  });
});

describe('a re-export with a source keeps its type specifiers', () => {
  it('writes a type specifier of a re-export as it stands', () => {
    expectDiffer('export { type A } from "./x";', 'export {} from "./x";');
    expectDiffer(
      'export { type A, b } from "./x";',
      'export { b } from "./x";',
    );
    expectSame('export type { A } from "./x";\nexport { f };', 'export { f };');
  });

  it('still removes a type specifier where no source is loaded by it', () => {
    expectSame('export { type A, b };', 'export { b };');
    expectDiffer('import { type A } from "./x";', 'import {} from "./x";');
    expectSame('import { type A, b } from "./x";', 'import { b } from "./x";');
  });
});

describe('a member with a decorated parameter counts as decorated', () => {
  it('keeps the parameter and return types of that member', () => {
    expectDiffer(
      'class A { m(@dec c: K): R {} }',
      'class A { m(@dec c: L): R {} }',
    );
    expectDiffer(
      'class A { m(@dec c: K): R {} }',
      'class A { m(@dec c: K): S {} }',
    );
    expectDiffer(
      'class A { m(@dec c: K): R {} }',
      'class A { m(@dec c: K): S {} }',
      SHELL,
    );
    expectSame(
      'class A { m(@dec c: K): R {} n(d: K): R {} }',
      'class A { m(@dec c: K): R {} n(d: L): S {} }',
    );
  });
});

describe('a decorated method keeps its return type in its shape', () => {
  it('writes the return type of a decorated method in the class shell', () => {
    expectDiffer(
      'class A { @M() m(): B {} }',
      'class A { @M() m(): C {} }',
      SHELL,
    );
    expectSame(
      'class A { @M() m(): B { a(); } }',
      'class A { @M() m(): B { b(); } }',
      SHELL,
    );
    expectSame(
      '@D() class A { m(): B {} }',
      '@D() class A { m(): C {} }',
      SHELL,
    );
    expectSame('class A { m(): B {} }', 'class A { m(): C {} }', SHELL);
  });
});

describe('type-only imports are not there', () => {
  it('adding or removing the word type changes the writing', () => {
    expectDiffer("import type { A } from 'a';", "import { A } from 'a';");
    expectDiffer("import { type A } from 'a';", "import { A } from 'a';");
    expectDiffer('export type { A };', 'export { A };');
  });
});

describe('a function is written as a caller sees it', () => {
  it('leaves out a nested body when bodies are not kept', () => {
    expectSame('const f = () => { a(); };', 'const f = () => { b(); };', SHELL);
    expectDiffer(
      'const f = () => { a(); };',
      'const f = () => { b(); };',
      WHOLE,
    );
    expectSame('const f = () => a;', 'const f = () => { return a; };', SHELL);
    expectSame('function f() { a(); }', 'function f() { b(); }', SHELL);
    expectSame('class A { m() { a(); } }', 'class A { m() { b(); } }', SHELL);
    expectSame(
      'class A { get g() { return a; } }',
      'class A { get g() { return b; } }',
      SHELL,
    );
    expectSame(
      'class A { constructor() { a(); } }',
      'class A { constructor() { b(); } }',
      SHELL,
    );
  });

  it('keeps the kind of a function', () => {
    const kinds = [
      'x = function () {};',
      'x = () => {};',
      'x = function* () {};',
      'x = async function () {};',
      'x = async () => {};',
      'x = async function* () {};',
    ];
    for (const a of kinds)
      for (const b of kinds) if (a !== b) expectDiffer(a, b, SHELL);
    expectDiffer('function f() {}', 'const f = function () {};', SHELL);
  });

  it('keeps the name of a function expression', () => {
    expectDiffer('x = function g() {};', 'x = function () {};', SHELL);
    expectDiffer('x = function g() {};', 'x = function h() {};', SHELL);
  });

  it('keeps the parameters and which of them have a default', () => {
    expectDiffer('x = (a) => {};', 'x = (b) => {};', SHELL);
    expectDiffer('x = ({ a }) => {};', 'x = ({ b }) => {};', SHELL);
    expectDiffer('x = (a = 1) => {};', 'x = (a) => {};', SHELL);
    expectDiffer('x = ({ a = 1 }) => {};', 'x = ({ a }) => {};', SHELL);
    expectSame('x = (a = 1) => {};', 'x = (a = 2) => {};', SHELL);
    expectDiffer('x = ({ a = f() }) => {};', 'x = ({ a = g() }) => {};', SHELL);
    expectSame('x = ([a = f()]) => {};', 'x = ([a = g()]) => {};', SHELL);
    expectSame(
      'class A { constructor(private a = 1) {} }',
      'class A { constructor(private a = 2) {} }',
      SHELL,
    );
  });

  it('writes a default in the own text of the function', () => {
    const own = (source: string) => {
      const result = parsed(source);
      const statement = result.program.body[0];
      if (statement === undefined) throw new Error('no statement');
      return writer(result).written(statement, SHELL);
    };
    expect(own('function f(a = 1) {}')).not.toBe(own('function f(a = 2) {}'));
    expect(own('function f() { a(); }')).not.toBe(own('function f() { b(); }'));
    expect(own('function f() { return () => a; }')).toBe(
      own('function f() { return () => b; }'),
    );
  });

  it('writes the node itself as a caller sees it when it is not the top', () => {
    const result = parsed('function f(a = 1) { g(); }');
    const fn = result.program.body[0];
    if (fn === undefined) throw new Error('no statement');
    expect(writer(result).canon(fn, SHELL, false)).toEqual({
      async: false,
      blank: true,
      generator: false,
      id: { decorators: [], name: 'f', type: 'Identifier' },
      params: [
        {
          decorators: [],
          left: { decorators: [], name: 'a', type: 'Identifier' },
          right: { def: true },
          type: 'AssignmentPattern',
        },
      ],
      type: 'FunctionDeclaration',
    });
    expect(writer(result).canon(fn, WHOLE, false)).toHaveProperty('body');
  });

  it('keeps what stands outside the function', () => {
    expectDiffer('class A { m() {} }', 'class A { n() {} }', SHELL);
    expectDiffer('class A { m() {} }', 'class A { static m() {} }', SHELL);
    expectDiffer('class A { m() {} }', 'class A { get m() {} }', SHELL);
    expectDiffer('class A { m() {} }', 'class A { [m]() {} }', SHELL);
    expectDiffer('class A { x = a; }', 'class A { x = b; }', SHELL);
    expectDiffer(
      'class A { static { a(); } }',
      'class A { static { b(); } }',
      SHELL,
    );
    expectDiffer('x = { m() {} };', 'x = { m: function () {} };', SHELL);
  });
});

describe('kept comments', () => {
  it('leaves out every comment that is not kept', () => {
    expectSame('// a\nf(); /* b */ g(/** c */);', 'f(); g();');
    expectSame('/* eslint-disable */\nf();', 'f();');
  });

  it('keeps each marker a tool reads', () => {
    const markers = [
      '/* @__PURE__ */',
      '/* #__PURE__ */',
      '/* @__NO_SIDE_EFFECTS__ */',
      '/* #__NO_SIDE_EFFECTS__ */',
      `/** ${AT}vitest-environment jsdom */`,
      `/** ${AT}jest-environment jsdom */`,
      `/** ${AT}module-tag slow */`,
      '/** @jsx h */',
      '/** @jsxImportSource preact */',
      '// alibi-always-run',
    ];
    for (const marker of markers) expectDiffer(`${marker}\nf();`, 'f();');
  });

  it('writes a kept comment into the innermost node, after its children before it', () => {
    const result = parsed('x = /* @__PURE__ */ f();');
    const out = writer(result).canon(result.program, WHOLE) as {
      body: [{ expression: Record<string, unknown> }];
    };
    expect(out.body[0].expression['//']).toEqual([[1, '@__PURE__']]);
  });

  it('places a comment before the first token or after the last in the program', () => {
    const result = parsed(
      `/** ${AT}vitest-environment jsdom */\nf();\n// alibi-always-run\n`,
    );
    const out = writer(result).canon(result.program, WHOLE) as Record<
      string,
      unknown
    >;
    expect(out['//']).toEqual([
      [0, `* ${AT}vitest-environment jsdom`],
      [1, 'alibi-always-run'],
    ]);
  });

  it('keeps where a kept comment stands', () => {
    expectDiffer('/* @__PURE__ */ f(); g();', 'f(); /* @__PURE__ */ g();');
    expectDiffer('x = /* @__PURE__ */ f();', '/* @__PURE__ */ x = f();');
    expectDiffer('// alibi-always-run\nf();', 'f();\n// alibi-always-run');
    expectSame('/* @__PURE__ */ f();', '/*   @__PURE__   */   f();');
  });

  it('keeps a comment that sits in a part the writing leaves out', () => {
    expectDiffer('x = (/* @__PURE__ */ f()) as T;', 'x = f() as T;');
    expectDiffer('let a: /* @__PURE__ */ T;', 'let a: T;');
  });

  it('writes in a shape only a comment in its name or in a parameter outside every default', () => {
    const own = (source: string) => {
      const result = parsed(source);
      const statement = result.program.body[0];
      if (statement?.type !== 'ExpressionStatement')
        throw new Error('no statement');
      const assigned = statement.expression;
      if (assigned.type !== 'AssignmentExpression')
        throw new Error('no assignment');
      return writer(result).written(assigned.right, SHELL);
    };
    expectSame('x = () => /* @__PURE__ */ f();', 'x = () => f();', SHELL);
    expect(own('x = () => /* @__PURE__ */ f();')).not.toBe(
      own('x = () => f();'),
    );
    expectSame(
      'x = (a = /* @__PURE__ */ f()) => 1;',
      'x = (a = f()) => 1;',
      SHELL,
    );
    expect(own('x = (a = /* @__PURE__ */ f()) => 1;')).not.toBe(
      own('x = (a = f()) => 1;'),
    );
    expectSame('x = (a, /* @__PURE__ */ b) => 1;', 'x = (a, b) => 1;', SHELL);
    expectDiffer(
      'x = ({ a = 1, /* @__PURE__ */ b }) => 1;',
      'x = ({ a = 1, b }) => 1;',
      SHELL,
    );
    expectSame(
      'x = function /* @__PURE__ */ g() {};',
      'x = function g() {};',
      SHELL,
    );
  });

  it('leaves out a comment in a body that is not written', () => {
    expectSame('x = () => g(/* @__PURE__ */ f());', 'x = () => g(f());', SHELL);
    expectSame(
      'x = () => { /* @__PURE__ */ f(); };',
      'x = () => { f(); };',
      SHELL,
    );
    expectSame(
      'x = (a = g(/* @__PURE__ */ f())) => 1;',
      'x = (a = g(f())) => 1;',
      SHELL,
    );
    expectDiffer(
      'x = () => g(/* @__PURE__ */ f());',
      'x = () => g(f());',
      WHOLE,
    );
  });

  it('lists every kept comment of the file in marks, in source order', () => {
    const text = '// alibi-always-run\n// plain\nx = /* #__PURE__ */ f();\n';
    expect(writer(parsed(text)).marks).toEqual([
      { text: 'alibi-always-run', start: 0, end: 19 },
      { text: '#__PURE__', start: 33, end: 48 },
    ]);
  });
});

describe('nothing else is left out', () => {
  it('keeps the kind of the file', () => {
    expectDiffer("import type A from 'a';", '');
  });

  it('keeps syntax no rule names', () => {
    expectDiffer('label: for (;;) break label;', 'for (;;) break;');
    expectDiffer('x = <a b="c" />;', 'x = <a b="d" />;', WHOLE, 'a.tsx');
    expectDiffer('using a = f();', 'const a = f();');
    expectDiffer(
      "import a from 'a' with { type: 'json' };",
      "import a from 'a';",
    );
  });
});

describe('a default that cannot be marked is written whole in the shape', () => {
  const shapeOf = (source: string) => {
    const result = parsed(source);
    const statement = result.program.body[0];
    if (statement === undefined) throw new Error('no statement');
    return writer(result).written(statement, SHELL, false);
  };
  const differ = (a: string, b: string) =>
    expect(shapeOf(a)).not.toBe(shapeOf(b));
  const same = (a: string, b: string) => expect(shapeOf(a)).toBe(shapeOf(b));

  it('read as text: an argument of a call, its default and a function nested in it', () => {
    differ('g((a = f()) => {});', 'g((a = h()) => {});');
    differ('g((a = () => f()) => {});', 'g((a = () => h()) => {});');
    differ('g(((a = f()) => {}) as any);', 'g(((a = h()) => {}) as any);');
  });

  it('read as text: a property value of an object literal', () => {
    differ('x = { k: (a = f()) => {} };', 'x = { k: (a = h()) => {} };');
    differ(
      'x = { k: function (a = function n() { f(); }) {} };',
      'x = { k: function (a = function n() { h(); }) {} };',
    );
  });

  it('read as text: a first parameter that is an object pattern, with or without its own default', () => {
    differ('x = ({ a } = f()) => {};', 'x = ({ a } = h()) => {};');
    differ('x = ({ a }, b = f()) => {};', 'x = ({ a }, b = h()) => {};');
    differ('x = ({ a = () => f() }) => {};', 'x = ({ a = () => h() }) => {};');
  });

  it('a default whose target is a pattern', () => {
    differ('x = ([a] = f()) => {};', 'x = ([a] = h()) => {};');
    differ(
      'x = (n, { a } = { a: () => f() }) => {};',
      'x = (n, { a } = { a: () => h() }) => {};',
    );
  });

  it('a default that is an anonymous function or class', () => {
    differ('x = (a = () => f()) => {};', 'x = (a = () => h()) => {};');
    differ('x = (a = (b) => f()) => {};', 'x = (a = (c) => f()) => {};');
    differ(
      'x = (a = function () { f(); }) => {};',
      'x = (a = function () { h(); }) => {};',
    );
    differ(
      'x = (a = class { m() { f(); } }) => {};',
      'x = (a = class { m() { h(); } }) => {};',
    );
  });

  it('a default that can be marked is blanked as before', () => {
    same('function f(a = g()) {}', 'function f(a = h()) {}');
    same('x = (a = g()) => {};', 'x = (a = h()) => {};');
    same(
      'x = (a = function n() { g(); }) => {};',
      'x = (a = function n() { h(); }) => {};',
    );
    same('x = ([a = g()]) => {};', 'x = ([a = h()]) => {};');
    differ('x = (a = g()) => {};', 'x = (a) => {};');
  });

  it("leaves the function's own text as it was", () => {
    const own = (source: string) => {
      const result = parsed(source);
      const statement = result.program.body[0];
      if (statement === undefined) throw new Error('no statement');
      return writer(result).written(statement, SHELL);
    };
    expect(own('function f(a = () => g()) {}')).toBe(
      own('function f(a = () => h()) {}'),
    );
    expect(own('function f(a = g()) {}')).not.toBe(
      own('function f(a = h()) {}'),
    );
  });

  it('with bodies kept nothing changes', () => {
    const whole = (source: string) => {
      const result = parsed(source);
      return writer(result).written(result.program, WHOLE);
    };
    expect(whole('g((a = f()) => {});')).not.toBe(whole('g((a = h()) => {});'));
  });
});
