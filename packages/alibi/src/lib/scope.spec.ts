import { isNode, POSITIONS, type Node } from './normal';
import { parse } from './parse';
import { declaredBy, scope, statementAt, type Resolution } from './scope';

function parsed(source: string, path = 'a.ts') {
  const result = parse(path, source);
  if (result === undefined) throw new Error(`does not parse: ${source}`);
  return result;
}

function nodes(value: unknown, out: Node[] = []): Node[] {
  if (Array.isArray(value)) for (const item of value) nodes(item, out);
  else if (typeof value === 'object' && value !== null) {
    if (isNode(value)) out.push(value);
    for (const [key, field] of Object.entries(value))
      if (!POSITIONS.has(key)) nodes(field, out);
  }
  return out;
}

const show = (r: Resolution | undefined): string => {
  if (r === undefined) return '-';
  if (r === 'local') return 'local';
  if (r.k === 'global') return 'global';
  if (r.k === 'import') return `import ${r.from} ${r.imported}`;
  return `top ${r.kind} ${r.at}`;
};

/** What `resolve` says of every identifier of that name, in source order. */
function ids(source: string, name: string, path = 'a.ts'): string[] {
  const p = parsed(source, path);
  const s = scope(p);
  return nodes(p.program)
    .filter(
      (n) =>
        (n.type === 'Identifier' || n.type === 'JSXIdentifier') &&
        n['name'] === name,
    )
    .sort((a, b) => Number(a['start']) - Number(b['start']))
    .map((n) => show(s.resolve(n)));
}

const bindingsOf = (source: string) =>
  Object.fromEntries(
    [...scope(parsed(source)).bindings].map(([name, b]) => [
      name,
      b.k === 'import' ? `import ${b.from} ${b.imported}` : `${b.kind} ${b.at}`,
    ]),
  );

describe('bindings: the module-level names of the normalized body', () => {
  it('takes every import that is not type-only, under its local name', () => {
    expect(
      bindingsOf(
        "import d, { a, b as c, 's-s' as e, type T } from 'm'; import * as ns from 'n'; import type U from 'o'; import { type V } from 'p';",
      ),
    ).toEqual({
      d: 'import m default',
      a: 'import m a',
      c: 'import m b',
      e: 'import m s-s',
      ns: 'import n *',
    });
  });

  it('makes no binding for a type-only specifier, also one the writing keeps', () => {
    const source =
      "import { type A, type B } from 'm'; export { type C } from 'n'; import { type D, e } from 'o'; const x = [A, C];";
    expect(bindingsOf(source)).toEqual({ e: 'import o e', x: 'const 3' });
    expect(ids(source, 'A')).toEqual(['-', '-', 'global']);
    expect(ids(source, 'C')).toEqual(['-', '-', 'global']);
  });

  it('takes each kind of top-level declaration, `at` counted in the normalized body', () => {
    expect(
      bindingsOf(
        "interface I {} const a = 1, { b } = o; let c; var d; function f() {} class C {} enum E {} namespace N {} import q = require('m'); export const g = 1; export default function h() {} type X = 1; using u = r;",
      ),
    ).toEqual({
      a: 'const 0',
      b: 'const 0',
      c: 'let 1',
      d: 'var 2',
      f: 'function 3',
      C: 'class 4',
      E: 'other 5',
      N: 'other 6',
      q: 'other 7',
      g: 'const 8',
      h: 'function 9',
      u: 'other 10',
    });
  });

  it('gives a name declared more than once the kind other, at its first statement', () => {
    expect(
      bindingsOf(
        'var x = 1; var x = 2; function f() {} namespace f { const y = 1 } enum E { A } enum E { B }',
      ),
    ).toEqual({ x: 'other 0', f: 'other 2', E: 'other 4' });
  });

  it('a name only a `declare` statement declares is a global', () => {
    expect(
      bindingsOf(
        'declare function df(): void; declare const dc: 1; declare class DC {} export const fn = df;',
      ),
    ).toEqual({ fn: 'const 0' });
    expect(
      ids('declare function df(): void; export const fn = df;', 'df'),
    ).toEqual(['-', 'global']);
    expect(ids('declare class DC {} class D extends DC {}', 'DC')).toEqual([
      '-',
      'global',
    ]);
  });

  it('an overload signature declares nothing; the implementation does', () => {
    expect(bindingsOf('function o(a: 1): void; function o(a: any) {}')).toEqual(
      { o: 'function 0' },
    );
  });
});

describe('where a declaration lands', () => {
  it('a `var` in a top-level block, branch, loop, try, catch, switch or label is module-level', () => {
    expect(
      bindingsOf(
        '{ var a } if (x) { var b } else var c; for (var d = 0;;) {} for (var e of y) {} while (z) { var f } try { var g } catch { var h } finally { var i } switch (w) { case 1: var j } l: { var k } do { var m } while (0)',
      ),
    ).toEqual({
      a: 'var 0',
      b: 'var 1',
      c: 'var 1',
      d: 'var 2',
      e: 'var 3',
      f: 'var 4',
      g: 'var 5',
      h: 'var 5',
      i: 'var 5',
      j: 'var 6',
      k: 'var 7',
      m: 'var 8',
    });
  });

  it('a `var` in a class static block is not module-level', () => {
    expect(
      bindingsOf('class C { static { var sv = 1; } } export const y = sv;'),
    ).toEqual({ C: 'class 0', y: 'const 1' });
    expect(
      ids('class C { static { var sv = 1; sv } } export const y = sv;', 'sv'),
    ).toEqual(['-', 'local', 'global']);
  });

  it('a function declared in a top-level block belongs to the block (module code is strict)', () => {
    expect(bindingsOf('{ function bf() {} } export const y = bf;')).toEqual({
      y: 'const 1',
    });
    expect(ids('{ function bf() {} bf } export const y = bf;', 'bf')).toEqual([
      '-',
      'local',
      'global',
    ]);
  });

  it('`let`, `const` and `class` belong to the nearest block', () => {
    expect(ids('{ let a; const b = a; class K {} K } a; K;', 'a')).toEqual([
      '-',
      'local',
      'global',
    ]);
    expect(ids('{ class K {} K } K;', 'K')).toEqual(['-', 'local', 'global']);
  });

  it('an enum in a block belongs to the block: oxc emits it as a `let`', () => {
    expect(bindingsOf('{ enum E { A } } export const y = E;')).toEqual({
      y: 'const 1',
    });
    expect(ids('{ enum E { A } E; } E;', 'E')).toEqual([
      '-',
      'local',
      'global',
    ]);
  });

  it('a `var` inside a function stays in it', () => {
    expect(ids('function f() { { var v } v } v;', 'v')).toEqual([
      '-',
      'local',
      'global',
    ]);
  });
});

describe('a function has two scopes', () => {
  it('a parameter default does not see the body', () => {
    expect(
      ids("const x = 'm'; function f(a = x) { var x = 'b'; return x; }", 'x'),
    ).toEqual(['-', 'top const 0', '-', 'local']);
    expect(
      ids("const x = 'm'; function g({ a = x } = {}) { let x = 'b'; }", 'x'),
    ).toEqual(['-', 'top const 0', '-']);
    expect(
      ids(
        "const x = 'm'; const h = (a = () => x) => { var x = 'b'; return a(); };",
        'x',
      ),
    ).toEqual(['-', 'top const 0', '-']);
  });

  it('a computed key of a parameter pattern does not see the body', () => {
    expect(
      ids("const x = 'k'; function f({ [x]: a }) { var x; }", 'x'),
    ).toEqual(['-', 'top const 0', '-']);
  });

  it('a parameter default sees the other parameters and the own name of a function expression', () => {
    expect(ids('const a = 1; function f(a, b = a) {}', 'a')).toEqual([
      '-',
      '-',
      'local',
    ]);
    expect(
      ids('const g = 1; const f = function g(b = g) { return g };', 'g'),
    ).toEqual(['-', '-', 'local', 'local']);
  });

  it("a parameter's decorator is resolved outside the function's parameters", () => {
    expect(
      ids("const x = 'm'; class C { m(@dec(x) x: string) { x } }", 'x'),
    ).toEqual(['-', 'top const 0', '-', 'local']);
  });

  it("a member's decorator is resolved outside the class body, the class's own name visible", () => {
    expect(ids('class C { @dec(C) m() {} } const z = C;', 'C')).toEqual([
      '-',
      'top class 0',
      'top class 0',
    ]);
    expect(ids('const D = class C { @dec(C) m() {} };', 'C')).toEqual([
      '-',
      'local',
    ]);
    expect(ids('const m = 1; class C { m = 2; @dec(m) n() {} }', 'm')).toEqual([
      '-',
      '-',
      'top const 0',
    ]);
  });

  it("a class's decorator does not see the class's own name", () => {
    expect(ids('@dec(C) class C {}', 'C')).toEqual(['top class 0', '-']);
  });
});

describe("a class declaration's own name inside it", () => {
  it("is the declaration's binding: the module binding at the top level", () => {
    expect(
      ids('class C extends C { static s = C; m() { return C.x } }', 'C'),
    ).toEqual(['-', 'top class 0', 'top class 0', 'top class 0']);
    expect(
      ids('function f() { class C { m() { return C } } return C } C;', 'C'),
    ).toEqual(['-', 'local', 'local', 'global']);
  });

  it("a class expression's own name stays local", () => {
    expect(
      ids(
        'const B = 1; const A = class B { static s = B; m() { return B } };',
        'B',
      ),
    ).toEqual(['-', '-', 'local', 'local']);
  });
});

describe('what else is local', () => {
  it('a catch parameter, the head of a for, a class own name, an enum member inside its enum', () => {
    expect(ids('const e = 1; try {} catch (e) { e } e;', 'e')).toEqual([
      '-',
      '-',
      'local',
      'top const 0',
    ]);
    expect(
      ids('const i = 1; for (let i = 0; i < 1; i++) { i } i;', 'i'),
    ).toEqual(['-', '-', 'local', 'local', 'local', 'top const 0']);
    expect(ids('const k = 1; for (const k of [k]) {} k;', 'k')).toEqual([
      '-',
      '-',
      'local',
      'top const 0',
    ]);
    expect(
      ids('const C = 1; const D = class C { m() { return C } };', 'C'),
    ).toEqual(['-', '-', 'local']);
    expect(
      ids('const C = 1; const D = class C extends Base { static s = C };', 'C'),
    ).toEqual(['-', '-', 'local']);
    expect(ids('const A = 9; enum E { A = 1, B = A } A;', 'A')).toEqual([
      '-',
      '-',
      'local',
      'top const 0',
    ]);
  });

  it('`arguments` inside a function that is no arrow', () => {
    expect(
      ids(
        'function f() { return arguments } const g = () => arguments;',
        'arguments',
      ),
    ).toEqual(['local', 'global']);
  });

  it('an identifier in a static block or a field initializer sees the class name and not the fields', () => {
    expect(
      ids("const x = 'm'; class C { x = 1; y = x; static { x } }", 'x'),
    ).toEqual(['-', '-', 'top const 0', 'top const 0']);
  });
});

describe('what is a reference', () => {
  it('not a property after a dot, a key, a label or a declared name', () => {
    expect(
      ids(
        'const a = 1; o.a; ({ a: 1 }); class K { a() {} }; a: for (;;) { break a; }',
        'a',
      ),
    ).toEqual(['-', '-', '-', '-', '-', '-']);
  });

  it('a computed member and key are', () => {
    expect(
      ids('const a = 1; o[a]; ({ [a]: 1 }); class K { [a]() {} }', 'a'),
    ).toEqual(['-', 'top const 0', 'top const 0', 'top const 0']);
  });

  it('a shorthand property, an export specifier of a local name, an assignment target are', () => {
    expect(
      ids(
        'let a = 1; ({ a }); export { a as b }; a = 2; ({ a } = o); [a] = o;',
        'a',
      ),
    ).toEqual([
      '-',
      '-',
      'top let 0',
      'top let 0',
      'top let 0',
      '-',
      'top let 0',
      'top let 0',
    ]);
    expect(ids("export { a } from 'm';", 'a')).toEqual(['-', '-']);
  });

  it('nothing in a type that the writing leaves out', () => {
    expect(
      ids(
        'const T = 1; let a: T; function f(p: T): T {} const b = a as T; type U = T;',
        'T',
      ),
    ).toEqual(['-', '-', '-', '-', '-', '-']);
  });

  it('a type name in a kept type (a decorated class) is', () => {
    expect(
      ids(
        'class Dep {} @dec class C { constructor(private d: Dep, e: ns.Dep) {} }',
        'Dep',
      ),
    ).toEqual(['-', 'top class 0', '-']);
    expect(
      ids(
        'class Dep {} class C { @dec m(d: Dep): Dep {} n(d: Dep) {} }',
        'Dep',
      ),
    ).toEqual(['-', 'top class 0', 'top class 0', '-']);
    expect(
      ids(
        "import { Dep } from 'm'; @dec class C { constructor(Dep: Dep) {} }",
        'Dep',
      ),
    ).toEqual(['-', '-', '-', 'import m Dep']);
  });

  it('`import x = N.y` and `export =` read a value', () => {
    expect(ids('const N = { y: 1 }; import x = N.y; export = N;', 'N')).toEqual(
      ['-', 'top const 0', 'top const 0'],
    );
  });
});

describe('JSX', () => {
  const tsx =
    '/** @jsx h */ const h = (t: any) => t; const Foo = 1; const lower = { item: 2 }; const a = <div><Foo /><lower.item /><this.x /><_x /></div>; const b = 1;';

  it('`jsx` says whether a node holds an element or a fragment', () => {
    const p = parsed(tsx, 'a.tsx');
    const s = scope(p);
    const [, , , a, b] = p.program.body;
    expect(s.jsx(a as object)).toBe(true);
    expect(s.jsx(b as object)).toBe(false);
    expect(s.jsx(parsed('const f = <></>;', 'a.tsx').program)).toBe(true);
  });

  it('a tag that is no intrinsic is a reference, `lower.item` included', () => {
    expect(ids(tsx, 'Foo', 'a.tsx')).toEqual(['-', 'top const 1']);
    expect(ids(tsx, 'lower', 'a.tsx')).toEqual(['-', 'top const 2']);
    expect(ids(tsx, 'div', 'a.tsx')).toEqual(['-', '-']);
    expect(ids(tsx, 'h', 'a.tsx')).toEqual(['-']);
  });
});

describe('the lean', () => {
  it('inside a namespace body every name with a module-level binding is that binding', () => {
    expect(
      ids('const x = 1; namespace N { const x = 2; export const y = x; }', 'x'),
    ).toEqual(['-', '-', 'top const 0']);
    expect(
      ids('namespace N { const z = 2; export const y = z; }', 'z'),
    ).toEqual(['-', 'local']);
  });

  it('inside `with` too', () => {
    expect(ids('var x = 1; with (o) { x; }', 'x', 'a.js')).toEqual([
      '-',
      'top var 0',
    ]);
  });
});

describe('a direct eval is outside the claim', () => {
  it('a name an eval builds has no identifier, so no reference', () => {
    const source = "const secret = 'v1'; const f = () => eval('sec' + 'ret');";
    expect(ids(source, 'secret')).toEqual(['-']);
    expect(ids(source, 'eval')).toEqual(['global']);
  });
});

describe('assigned', () => {
  it('by name, in any scope, by every kind of assignment', () => {
    const s = scope(
      parsed(
        'let a, b, c, d, e, f, g; function h() { let a; a = 1 } b += 1; c++; for (d in o); for (const e of o); ({ x: f } = o); [g] = o; let k = 1;',
      ),
    );
    for (const name of ['a', 'b', 'c', 'd', 'e', 'f', 'g'])
      expect(s.assigned(name), name).toBe(true);
    expect(s.assigned('k')).toBe(false);
    expect(s.assigned('h')).toBe(false);
  });

  it('sees through a type wrapper', () => {
    expect(scope(parsed('let a; (a as any) = 1; a! += 1;')).assigned('a')).toBe(
      true,
    );
  });
});

describe('the helpers for the forms', () => {
  it('declaredBy gives the declaring nodes, statementAt the index of the top-level statement', () => {
    const p = parsed(
      'type T = 1; const a = 1; class C {} function f() { return a }',
    );
    const s = scope(p);
    expect(declaredBy(s, 'a').map((n) => n.type)).toEqual([
      'VariableDeclarator',
    ]);
    expect(declaredBy(s, 'C').map((n) => n.type)).toEqual(['ClassDeclaration']);
    const ret = nodes(p.program).find((n) => n.type === 'ReturnStatement');
    expect(ret && statementAt(s, ret)).toBe(2);
  });
});

/** For every identifier of that name in source order: the index (among them) of the one `local` gives, or `-`. */
function decls(
  source: string,
  name: string,
  path = 'a.ts',
): Array<number | '-'> {
  const p = parsed(source, path);
  const s = scope(p);
  const same = nodes(p.program)
    .filter(
      (n) =>
        (n.type === 'Identifier' || n.type === 'JSXIdentifier') &&
        n['name'] === name,
    )
    .sort((a, b) => Number(a['start']) - Number(b['start']));
  return same.map((n) => {
    const d = s.local(n);
    return d === undefined ? '-' : same.indexOf(d as Node);
  });
}

describe('local: the identifier that declares a local binding', () => {
  it('a let in a function body, read and assigned in two nested functions and in the body', () => {
    expect(
      decls(
        'function f() { let x = 1; const g = () => { x = 2; const h = function () { return x; }; }; return x; }',
        'x',
      ),
    ).toEqual(['-', 0, 0, 0]);
  });

  it('a parameter', () => {
    expect(decls('function f(p, q = p) { return p; }', 'p')).toEqual([
      '-',
      0,
      0,
    ]);
  });

  it('a destructured const: each name its own node', () => {
    const source =
      'function f(o: any) { const { a, b: [c] } = o; return [a, c, b]; }';
    expect(decls(source, 'a')).toEqual(['-', '-', 1]);
    expect(decls(source, 'c')).toEqual(['-', 0]);
    expect(decls(source, 'b')).toEqual(['-', '-']);
  });

  it('a var inside a block: the function-level binding', () => {
    expect(
      decls('function f() { if (1) { var v = 1; } return v; }', 'v'),
    ).toEqual(['-', 0]);
  });

  it('shadowing: an inner let and an outer let are different nodes', () => {
    expect(
      decls('function f() { let x = 1; { let x = 2; x; } return x; }', 'x'),
    ).toEqual(['-', '-', 1, 0]);
  });

  it("a named function expression's own name, a class expression's inner name", () => {
    expect(decls('const f = function g() { return g; };', 'g')).toEqual([
      '-',
      0,
    ]);
    expect(decls('const A = class B { m() { return B; } };', 'B')).toEqual([
      '-',
      0,
    ]);
  });

  it('a catch parameter and a for head', () => {
    expect(decls('try {} catch (e) { e; }', 'e')).toEqual(['-', 0]);
    expect(
      decls('function f(ks: number[]) { for (const k of ks) { k; } }', 'k'),
    ).toEqual(['-', 0]);
  });

  it('a function and a class declared in a function body', () => {
    expect(
      decls('function f() { function g() {} class C {} return [g, C]; }', 'g'),
    ).toEqual(['-', 0]);
    expect(decls('function f() { class C {} return C; }', 'C')).toEqual([
      '-',
      0,
    ]);
  });

  it('module-level, imported and global names, and what is no reference, give undefined', () => {
    expect(decls('let x = 1; function f() { return x; }', 'x')).toEqual([
      '-',
      '-',
    ]);
    expect(
      decls("import { y } from 'm'; function f() { return y; }", 'y'),
    ).toEqual(['-', '-', '-']);
    expect(decls('function f() { return Math; }', 'Math')).toEqual(['-']);
    expect(decls('function f(o: any) { return o.p; }', 'p')).toEqual(['-']);
  });

  it('the implicit arguments of a function has no declaring node', () => {
    expect(decls('function f() { return arguments; }', 'arguments')).toEqual([
      '-',
    ]);
  });

  it('the lean gives no single declaration: a namespace body, with', () => {
    expect(
      decls('namespace N { const z = 1; export const w = z; }', 'z'),
    ).toEqual(['-', '-']);
    expect(
      decls('function f(o) { var q = 1; with (o) { q; } }', 'q', 'a.js'),
    ).toEqual(['-', '-']);
  });
});
