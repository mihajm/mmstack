import {
  classTotal,
  knownGlobals,
  plain,
  primitive,
  total,
  type Options,
  type Verdict,
} from './forms';
import { isNode, type Node } from './normal';
import { parse } from './parse';
import { scope, statementAt, type Scope } from './scope';

const O: Options = { known: knownGlobals(false), runnerGlobals: false };

function parsed(source: string, path = 'a.ts') {
  const result = parse(path, source);
  if (result === undefined) throw new Error(`does not parse: ${source}`);
  return result;
}

/** The initializer of the top-level `a`, or the top-level class `A`. */
function subject(source: string): { s: Scope; e: object; at: number } {
  const p = parsed(source);
  const s = scope(p);
  let e: object | undefined;
  for (const statement of p.program.body as unknown as Node[]) {
    const d =
      statement.type === 'ExportNamedDeclaration'
        ? statement['declaration']
        : statement;
    if (!isNode(d)) continue;
    if (d.type === 'ClassDeclaration' && (d['id'] as Node)['name'] === 'A')
      e = d;
    const declarators = d['declarations'];
    if (Array.isArray(declarators))
      for (const declarator of declarators as Node[])
        if (
          (declarator['id'] as Node)['name'] === 'a' &&
          isNode(declarator['init'])
        )
          e = declarator['init'];
  }
  if (e === undefined) throw new Error(`no subject: ${source}`);
  const at = statementAt(s, e);
  if (at === undefined) throw new Error('no statement');
  return { s, e, at };
}

const show = (v: Verdict): string =>
  v === false
    ? 'false'
    : v
        .map((a) =>
          a.k === 'settled'
            ? `settled ${a.from}`
            : `${a.k} ${a.from} ${a.name}`,
        )
        .join(', ') || 'true';

type Row = [row: string, source: string, verdict: string];
const r = (row: string, source: string, verdict: string): Row => [
  row,
  source,
  verdict,
];

const TOTAL: Row[] = [
  r('literal', 'const a = [1, "s", true, null, 1n, /re/g];', 'true'),
  r('literal: a tagged template is none', 'const a = String.raw`x`;', 'false'),
  r(
    'function',
    'const a = () => { throw new Error("never at declaration"); };',
    'true',
  ),
  r(
    'function: a default does not run',
    'const a = function (p = boom()) { return p; };',
    'true',
  ),
  r('function: a class expression is none', 'const a = class {};', 'false'),
  r('template', 'const k = 1; const a = `a${k}b${"c"}${1 + 2}`;', 'true'),
  r(
    'template: a part that is no primitive',
    'const o = {}; const a = `${o}`;',
    'false',
  ),
  r(
    'template: a part declared later',
    'const a = `${later}`; const later = 1;',
    'false',
  ),
  r(
    'object',
    'const k = 1; const a = { b: 1, k, m() {}, get g() { return 1; }, set s(v) {}, "q": 2, 3: 4, __proto__: null };',
    'true',
  ),
  r('object: spread', 'const o = {}; const a = { ...o };', 'false'),
  r('object: computed key', 'const k = "x"; const a = { [k]: 1 };', 'false'),
  r(
    'object: a value that is not total',
    'const a = { b: Date.now() };',
    'false',
  ),
  r('array', 'const k = 1; const a = [1, , k];', 'true'),
  r('array: spread', 'const k = [1]; const a = [...k];', 'false'),
  r('array: an element that is not total', 'const a = [Date.now()];', 'false'),
  r('conditional', 'const k = 1; const a = k ? {} : [];', 'true'),
  r(
    'conditional: a branch that is not total',
    'const k = 1; const a = k ? Date.now() : 1;',
    'false',
  ),
  r(
    'logical',
    'const k = 1; const o = {}; const a = [k && o, k || o, o ?? k];',
    'true',
  ),
  r(
    'logical: an operand that is not total',
    'const k = 1; const a = k && Date.now();',
    'false',
  ),
  r(
    'binary',
    'const k = 2; const a = [k + 1, k - 1, k * 1, k / 0, k % 1, k ** 2, k & 1, k | 1, k ^ 1, k << 1, k >> 1, k >>> 1, k < 1, k > 1, k <= 1, k >= 1, k == 1, k != 1, k === 1, k !== 1, "a" + k];',
    'true',
  ),
  r(
    'binary: an operand that is no primitive',
    'const o = {}; const a = o + 1;',
    'false',
  ),
  r('binary: a bigint is no primitive', 'const a = 1n + 1n;', 'false'),
  r(
    'binary: an operand declared later',
    'export const a = b + 1; const b = 2;',
    'false',
  ),
  r('binary: in', 'const o = {}; const a = "x" in o;', 'false'),
  r(
    'binary: instanceof',
    'const o = {}; const a = o instanceof Object;',
    'false',
  ),
  r('unary', 'const k = 1; const a = [-k, +k, !k, ~k, -"x", !null];', 'true'),
  r(
    'unary: an operand that is no primitive',
    'const o = {}; const a = -o;',
    'false',
  ),
  r('unary: a bigint is no primitive', 'const a = -1n;', 'false'),
  r(
    'unary: over a constant declared later',
    'const a = -b; const b = 1;',
    'false',
  ),
  r(
    'unary: over every operator, a constant declared later',
    'const a = [+b, !b, ~b]; const b = 1;',
    'false',
  ),
  r(
    'unary: over a named import',
    'import { p } from "./m"; const a = -p;',
    'settled ./m, primitive ./m p',
  ),
  r('unary: delete', 'const o = { x: 1 }; const a = delete o.x;', 'false'),
  r(
    'typeof and void',
    'const o = {}; const a = [typeof o, void o, typeof (() => 1)];',
    'true',
  ),
  r(
    'typeof: an operand declared later',
    'const a = typeof later; const later = 1;',
    'false',
  ),
  r('typeof: a global not known', 'const a = typeof window;', 'false'),
  r('name: a function declared later', 'const a = f; function f() {}', 'true'),
  r(
    'name: declared earlier',
    'let k; var v; class C {} enum E { A } const a = [k, v, C, E];',
    'true',
  ),
  r(
    'name: an import',
    'import { x } from "./m"; import d from "./d"; import * as ns from "./n"; const a = [x, d, ns];',
    'settled ./m, settled ./d, settled ./n',
  ),
  r(
    'name: a known global',
    'const a = [Object, undefined, NaN, Infinity, globalThis, Math, console];',
    'true',
  ),
  r('name: declared later', 'const a = later; let later = 1;', 'false'),
  r('name: a global not known', 'const a = process;', 'false'),
  r('name: only declared', 'declare const dc: number; const a = dc;', 'false'),
  r(
    'name: an enum declared in a block (oxc emits a let)',
    '{ enum E { A = 1 } } const a = E;',
    'false',
  ),
  r(
    'name: a namespace that holds no value',
    'namespace T { export type A = 1; } const a = T;',
    'false',
  ),
  r(
    'name: a namespace that holds a value',
    'namespace V { export const v = 1; } const a = V;',
    'false',
  ),
  r(
    'namespace member',
    'import * as ns from "./n"; const a = ns.x;',
    'settled ./n',
  ),
  r(
    'namespace member: computed',
    'import * as ns from "./n"; const a = ns["x"];',
    'false',
  ),
  r(
    'namespace member: optional chaining',
    'import * as ns from "./n"; const a = ns?.x;',
    'false',
  ),
  r(
    'namespace member: of a default import',
    'import d from "./d"; const a = d.x;',
    'false',
  ),
  r(
    'namespace member: of an object',
    'const o = { x: 1 }; const a = o.x;',
    'false',
  ),
  r(
    'built-in',
    'const k = "d"; const a = [Symbol(), Symbol("d"), Symbol(k), new Map(), new Set(), new WeakMap(), new WeakSet(), new Map];',
    'true',
  ),
  r(
    'built-in: a Symbol of no primitive',
    'const o = {}; const a = Symbol(o);',
    'false',
  ),
  r('built-in: a Symbol of a Symbol', 'const a = Symbol(Symbol());', 'false'),
  r(
    'built-in: a collection with an argument',
    'const a = new Map([[1, 2]]);',
    'false',
  ),
  r(
    'built-in: a module binding of that name',
    'class Map {} const a = new Map();',
    'false',
  ),
  r('built-in: another constructor', 'const a = new Date();', 'false'),
  r('built-in: an optional call', 'const a = Symbol?.();', 'false'),
  r('not total: await', 'export {}; const a = await 1;', 'false'),
  r('not total: this', 'const a = this;', 'false'),
  r('not total: an assignment', 'let k; const a = (k = 1);', 'false'),
  r('not total: a sequence', 'const a = (1, 2);', 'false'),
  r('not total: import()', 'const a = import("./m");', 'false'),
  r('not total: a call', 'const f = () => 1; const a = f();', 'false'),
  r(
    'not total: a wrapper is what it wraps',
    'const k = 1; const a = (k as number) satisfies number;',
    'true',
  ),
  r(
    'a primitive import read in a sum carries settled too',
    'import { p } from "./b"; export const a = `${p}!`;',
    'settled ./b, primitive ./b p',
  ),
  r(
    'a sum may grow too long; today it is total (not decided)',
    'const s0 = "xxxxxxxx"; const s1 = s0 + s0; const a = s1 + s1;',
    'true',
  ),
  r(
    'an object given a toString later is no primitive',
    'const o = {}; o.toString = () => { throw new Error("x"); }; const a = `${o}`;',
    'false',
  ),
];

const PRIMITIVE: Row[] = [
  r('literal', 'const a = [1, "s", true, null][0];', 'false'),
  r('literal: number', 'const a = 1;', 'true'),
  r('literal: string, boolean, null', 'const a = "s" ? true : null;', 'true'),
  r('literal: a bigint is none', 'const a = 1n;', 'false'),
  r('literal: a regular expression is none', 'const a = /x/;', 'false'),
  r('global', 'const a = undefined ?? NaN ?? Infinity;', 'true'),
  r('global: another known global', 'const a = Object;', 'false'),
  r('template', 'const k = 1; const a = `x${k}${"y"}`;', 'true'),
  r(
    'template: a part that is none',
    'const o = {}; const a = `x${o}`;',
    'false',
  ),
  r('binary', 'const a = 1 + "2" * 3;', 'true'),
  r('binary: a side that is none', 'const o = {}; const a = 1 + o;', 'false'),
  r('unary', 'const a = typeof void -+!~1;', 'true'),
  r(
    'unary: an operand that is none',
    'const o = {}; const a = typeof o;',
    'false',
  ),
  r(
    'conditional and logical',
    'const k = 1; const a = k ? k && "a" : (k || k) ?? 2;',
    'true',
  ),
  r(
    'conditional: an operand that is none',
    'const o = {}; const a = 1 ? o : 2;',
    'false',
  ),
  r(
    'name: a const of a primitive',
    'const k = 1 + 2; const j = k; const a = j;',
    'true',
  ),
  r(
    'name: a const declared later counts (total checks the order)',
    'const a = later; const later = 1;',
    'true',
  ),
  r('name: a loop', 'const a = b; const b = a;', 'false'),
  r('name: let', 'let k = 1; const a = k;', 'false'),
  r('name: var', 'var k = 1; const a = k;', 'false'),
  r('name: a pattern', 'const { k } = { k: 1 }; const a = k;', 'false'),
  r('name: a const of an object', 'const o = {}; const a = o;', 'false'),
  r(
    'name: a named import',
    'import { p } from "./m"; const a = p;',
    'primitive ./m p',
  ),
  r('name: a default import', 'import d from "./m"; const a = d;', 'false'),
  r(
    'name: a namespace member',
    'import * as ns from "./m"; const a = ns.p;',
    'false',
  ),
];

const PLAIN: Row[] = [
  r('literal', 'const a = "name";', 'true'),
  r('literal: a bigint', 'const a = 1n;', 'false'),
  r(
    'total and primitive: a template literal',
    'const k = "x"; const a = `row ${1} ${k}`;',
    'true',
  ),
  r(
    'total and primitive: a template with a let part',
    'let k = "x"; const a = `row ${k}`;',
    'false',
  ),
  r(
    'total and primitive: a template with a later constant',
    'const a = `row ${later}`; const later = "x";',
    'false',
  ),
  r(
    'total and primitive: a template with a call',
    'const a = `row ${String(1)}`;',
    'false',
  ),
  r('total and primitive: a negative number', 'const a = -1;', 'true'),
  r('total and primitive: a sum', 'const k = 2; const a = k + 1;', 'true'),
  r(
    'total and primitive: a conditional',
    'const k = 2; const a = k ? "a" : "b";',
    'true',
  ),
  r(
    'total and primitive: a unary over an object',
    'const o = {}; const a = typeof o;',
    'false',
  ),
  r(
    'object: values that are total and primitive',
    'const k = 2; const a = { t: -1, n: `${k}`, s: [k + 1] };',
    'true',
  ),
  r(
    'object',
    'const k = 1; const a = { timeout: 1, k, tags: ["a"], nested: { b: [null, , true] } };',
    'true',
  ),
  r(
    'object: an object with no usable toString stays plain',
    'const a = { toString: 1, __proto__: null };',
    'true',
  ),
  r('object: a method', 'const a = { m() {} };', 'false'),
  r('object: a getter', 'const a = { get g() { return 1; } };', 'false'),
  r('object: a function value', 'const a = { f: () => 1 };', 'false'),
  r('object: spread', 'const o = {}; const a = { ...o };', 'false'),
  r('object: computed key', 'const a = { ["k"]: 1 };', 'false'),
  r('array', 'const a = [1, "a", null];', 'true'),
  r('array: spread', 'const o = [1]; const a = [...o];', 'false'),
  r('name', 'const k = "name"; const a = k;', 'true'),
  r('name: local', 'const localK = "name"; const a = localK;', 'false'),
  r('name: declared later', 'const a = later; const later = 1;', 'false'),
  r(
    'name: no primitive, an object given a toString later',
    'const o = {}; o.toString = () => "x"; const a = o;',
    'false',
  ),
  r(
    'name: a named import',
    'import { p } from "./m"; const a = p;',
    'settled ./m, primitive ./m p',
  ),
];

const CLASSES: Row[] = [
  r(
    'a static field that reads the class itself (its statement is not earlier)',
    'class A { static s = A; }',
    'false',
  ),
  r(
    'no decorator',
    'class A { x = Date.now(); m() { throw new Error("x"); } static s = 1; static u; }',
    'true',
  ),
  r(
    'no decorator: on the class',
    'function dec(c: any) { return c; } @dec class A {}',
    'false',
  ),
  r(
    'no decorator: on a member',
    'function dec(...a: any[]) {} class A { @dec m() {} }',
    'false',
  ),
  r(
    'no decorator: on a parameter',
    'function dec(...a: any[]) {} class A { m(@dec p: number) {} }',
    'false',
  ),
  r(
    'no decorator: on a parameter property',
    'function dec(...a: any[]) {} class A { constructor(@dec private p: number) {} }',
    'false',
  ),
  r(
    'no static block',
    'class A { static { throw new Error("static block ran"); } }',
    'false',
  ),
  r('no computed member name', 'const k = "m"; class A { [k]() {} }', 'false'),
  r(
    'a static field that is not total',
    'class A { static s = (() => { throw new Error("static field ran"); })(); }',
    'false',
  ),
  r(
    'extends a class declared earlier',
    'class B {} class A extends B { static s = 1; }',
    'true',
  ),
  r(
    'extends a named import',
    'import { B } from "./b"; class A extends B {}',
    'settled ./b, class ./b B',
  ),
  r(
    'extends: a class declared later',
    'class A extends B {} class B {}',
    'false',
  ),
  r(
    'extends: a class binding given another value',
    'class B {} function f() { B = class X {}; } class A extends B {}',
    'false',
  ),
  r(
    'extends: a base that stops being a class',
    'class B {} (B as any) = 1; class A extends B {}',
    'false',
  ),
  r(
    'extends: a base with a decorator of its own',
    'function swap(c: any) { return c; } @swap class B {} class A extends B {}',
    'false',
  ),
  r(
    'extends: a base with a decorated member, refused until it is decided',
    'function dec(...a: any[]) {} class B { @dec m() {} } class A extends B {}',
    'false',
  ),
  r('extends: null', 'class A extends null {}', 'false'),
  r(
    'extends: a let that holds a class',
    'let B = class {}; class A extends B {}',
    'false',
  ),
  r('extends: a function', 'function B() {} class A extends B {}', 'false'),
  r(
    'extends: a default import',
    'import B from "./b"; class A extends B {}',
    'false',
  ),
  r(
    'extends: a namespace member',
    'import * as ns from "./b"; class A extends ns.B {}',
    'false',
  ),
  r(
    'extends: a call',
    'const f = () => class {}; class A extends f() {}',
    'false',
  ),
  r('extends: a global', 'class A extends Error {}', 'false'),
  r('a class expression is no declaration', 'const a = class {};', 'false'),
];

const locals = (name: string) => name.startsWith('local');

describe('total', () => {
  it.each(TOTAL)('%s', (_, source, verdict) => {
    const { s, e, at } = subject(source);
    expect(show(total(e, s, at, O))).toBe(verdict);
  });
});

describe('primitive', () => {
  it.each(PRIMITIVE)('%s', (_, source, verdict) => {
    const { s, e } = subject(source);
    expect(show(primitive(e, s, O))).toBe(verdict);
  });

  it('a global named undefined is primitive only when the known set has it', () => {
    const { s, e } = subject('const a = undefined;');
    expect(primitive(e, s, { known: new Set(), runnerGlobals: false })).toBe(
      false,
    );
  });
});

describe('plain', () => {
  it.each(PLAIN)('%s', (_, source, verdict) => {
    const { s, e, at } = subject(source);
    expect(show(plain(e, s, at, O, locals))).toBe(verdict);
  });
});

describe('classTotal', () => {
  it.each(CLASSES)('%s', (_, source, verdict) => {
    const { s, e, at } = subject(source);
    expect(show(classTotal(e, s, at, O))).toBe(verdict);
  });

  it('an accessor member: the installed node has no such syntax, the module does not load', () => {
    for (const source of [
      'class A { static accessor t = 2; }',
      'class A { accessor t = 2; }',
    ]) {
      const { s, e, at } = subject(source);
      expect(show(classTotal(e, s, at, O)), source).toBe('false');
      expect(
        show(classTotal(e, s, at, { ...O, defineFields: false })),
        source,
      ).toBe('false');
    }
  });
});

const B =
  'class B { static set x(v: number) { throw new Error("setter ran"); } } ';
/** Each source, as classTotal answers it with fields assigned and with fields defined (also when the option is absent). */
const ASSIGNED: Array<
  [row: string, source: string, assigned: string, defined: string]
> = [
  [
    'a base with a static setter of that name',
    `${B}class A extends B { static x = 1; }`,
    'false',
    'true',
  ],
  [
    'a base with a static setter of another name',
    `${B}class A extends B { static y = 1; }`,
    'false',
    'true',
  ],
  [
    'a base with a static getter only',
    'class B { static get x() { return 0; } } class A extends B { static x = 1; }',
    'false',
    'true',
  ],
  [
    'a plain base',
    'class B {} class A extends B { static x = 1; }',
    'false',
    'true',
  ],
  [
    'a base and a private static field',
    'class B {} class A extends B { static #x = 1; }',
    'false',
    'true',
  ],
  [
    'a base and a static field with no initializer',
    `${B}class A extends B { static x: number; }`,
    'true',
    'true',
  ],
  [
    'a base and an instance field',
    'class B { set x(v: number) {} } class A extends B { x = 1; }',
    'true',
    'true',
  ],
  [
    'no base, an ordinary name',
    'class A { static x = 1; static toString = 1; static call = 1; }',
    'true',
    'true',
  ],
  [
    'no base, an own static setter of that name',
    'class A { static set x(v: number) {} static x = 1; }',
    'false',
    'true',
  ],
  [
    'no base, an own static setter declared after the field',
    'class A { static x = 1; static set x(v: number) {} }',
    'false',
    'true',
  ],
  [
    'no base, an own static getter of that name',
    'class A { static get x() { return 0; } static x = 1; }',
    'false',
    'true',
  ],
  [
    'no base, an own setter of another name',
    'class A { static set y(v: number) {} static x = 1; }',
    'true',
    'true',
  ],
  [
    'no base, an own instance setter of that name',
    'class A { set x(v: number) {} static x = 1; }',
    'true',
    'true',
  ],
  ['no base, static name', 'class A { static name = "n"; }', 'false', 'true'],
  ['no base, static length', 'class A { static length = 1; }', 'false', 'true'],
  ['no base, static caller', 'class A { static caller = 1; }', 'false', 'true'],
  [
    'no base, static arguments',
    'class A { static arguments = 1; }',
    'false',
    'true',
  ],
  [
    'no base, static __proto__',
    'class A { static __proto__ = null; }',
    'false',
    'true',
  ],
  [
    'no base, a string key that is a read-only name',
    'class A { static "name" = "n"; }',
    'false',
    'true',
  ],
  [
    'no base, a static field with no initializer',
    'class A { static name: string; }',
    'true',
    'true',
  ],
];

describe('classTotal when the compiler assigns class fields', () => {
  it.each(ASSIGNED)('%s', (_, source, assigned, defined) => {
    const { s, e, at } = subject(source);
    expect(show(classTotal(e, s, at, { ...O, defineFields: false }))).toBe(
      assigned,
    );
    expect(show(classTotal(e, s, at, { ...O, defineFields: true }))).toBe(
      defined,
    );
    expect(show(classTotal(e, s, at, O))).toBe(defined);
  });
});

describe('knownGlobals', () => {
  it('names the engine globals, and the runner globals only with globals on', () => {
    expect(knownGlobals(false).has('Object')).toBe(true);
    expect(knownGlobals(false).has('it')).toBe(false);
    expect(knownGlobals(true).has('it')).toBe(true);
    expect(knownGlobals(true).size).toBe(knownGlobals(false).size + 9);
  });

  it('names no typed array, no ArrayBuffer, nothing of the environment', () => {
    for (const name of [
      'ArrayBuffer',
      'Uint8Array',
      'Float16Array',
      'window',
      'process',
      'document',
      'require',
    ])
      expect(knownGlobals(true).has(name), name).toBe(false);
  });
});
