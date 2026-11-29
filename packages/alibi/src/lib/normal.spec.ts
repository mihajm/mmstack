import {
  compilerReadTypes,
  holders,
  readAsText,
  unmarkedDefault,
  isNode,
  leftOut,
  normalFields,
  POSITIONS,
  removedFromClassBody,
  removedFromList,
  standIn,
  type CompilerRead,
  type Fields,
} from './normal';
import { parse, type Parsed } from './parse';
import { writer } from './written';

function parsed(source: string, path = 'a.ts'): Parsed {
  const result = parse(path, source);
  if (result === undefined) throw new Error(`does not parse: ${source}`);
  return result;
}

const written = (p: Parsed) => writer(p).written(p.program, { bodies: true });

/** The normalized tree built from `normal.ts` alone, in the writing's format. */
function mine(value: unknown, read: CompilerRead, raw: boolean): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean')
    return value;
  if (typeof value === 'number')
    return { n: Object.is(value, -0) ? '-0' : String(value) };
  if (typeof value === 'bigint') return { b: value.toString() };
  if (Array.isArray(value)) return value.map((x) => mine(x, read, raw));
  if (typeof value !== 'object') throw new Error(typeof value);
  const node = (raw ? value : standIn(value)) as Fields;
  const out: Fields = {};
  for (const field of normalFields(node, read, raw))
    out[field.key] = mine(field.value, read, raw || field.raw);
  return Object.fromEntries(
    Object.keys(out)
      .sort()
      .map((key) => [key, out[key]]),
  );
}

/** Every node object reached by the normalized walk. */
function reached(p: Parsed): Set<object> {
  const read = compilerReadTypes(p.program);
  const seen = new Set<object>();
  const visit = (value: unknown, raw: boolean) => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item, raw);
      return;
    }
    if (typeof value !== 'object' || value === null) return;
    seen.add(value);
    for (const field of normalFields(value as Fields, read, raw))
      visit(field.value, raw || field.raw);
  };
  visit(p.program, false);
  return seen;
}

function identifiers(value: unknown, out: Fields[] = []): Fields[] {
  if (Array.isArray(value)) for (const item of value) identifiers(item, out);
  else if (typeof value === 'object' && value !== null) {
    if (isNode(value) && value.type === 'Identifier') out.push(value);
    for (const [key, field] of Object.entries(value))
      if (!POSITIONS.has(key)) identifiers(field, out);
  }
  return out;
}

const CASES: Array<[string, string, string[], string[], string?]> = [
  [
    'type annotations',
    'let a1: T1 = 1; function f1(p1: T2): T3 { return p1 }',
    ['T1', 'T2', 'T3'],
    ['a1', 'p1', 'f1'],
  ],
  [
    'type parameters and arguments',
    'function g1<T4>(x: T5) {} g1<T6>(1); class C1 extends B1<T7> {}',
    ['T4', 'T5', 'T6', 'T7'],
    ['g1', 'C1', 'B1'],
  ],
  ['interface', 'interface I1 { i1: 1 } const k1 = 1', ['I1', 'i1'], ['k1']],
  ['type alias', 'type A1 = { a2: 1 }; const k2 = 1', ['A1', 'a2'], ['k2']],
  [
    'overload',
    'function o1(q1: 1): void; function o1(q2: any) {}',
    ['q1'],
    ['o1', 'q2'],
  ],
  [
    'declare',
    'declare const d1: 1; declare function d2(): void; declare class D3 {} declare namespace D4 {} declare enum D5 {} const k3 = 1',
    ['d1', 'd2', 'D3', 'D4', 'D5'],
    ['k3'],
  ],
  [
    'import type',
    "import type { t1 } from 'm'; import { v1 } from 'm';",
    ['t1'],
    ['v1'],
  ],
  [
    'export type',
    "export type { t2 } from 'm'; export type * from 'n'; export { v2 } from 'm';",
    ['t2'],
    ['v2'],
  ],
  [
    'export of removed',
    'export interface I2 {} export default interface I3 {} export declare const d6: 1; export const v3 = 1',
    ['I2', 'I3', 'd6'],
    ['v3'],
  ],
  [
    'import type equals',
    "import type q3 = require('m'); import q4 = require('m');",
    ['q3'],
    ['q4'],
  ],
  [
    'specifiers',
    "import { type t3, v4 } from 'm'; export { type t4, v5 } from 'm'; export { type t6, v6 };",
    ['t3', 't6'],
    ['v4', 'v5', 't4', 'v6'],
  ],
  [
    'an import of type specifiers only keeps them',
    "import { type t7, type t8 } from 'm'; import d1, { type t9 } from 'n'; import { type t10, v7 } from 'o';",
    ['t9', 't10'],
    ['t7', 't8', 'd1', 'v7'],
  ],
  [
    'class body',
    'abstract class C2 { declare d7: 1; [k: string]: any; m1(): void; m1() {} abstract m2(): void; abstract f2: 1; abstract accessor f3: 1; f4 = 1 }',
    ['d7', 'k', 'm2', 'f2', 'f3'],
    ['C2', 'm1', 'f4'],
  ],
  [
    'wrappers',
    'const w1 = (w2 as T8) || (w3 satisfies T9) || (<T10>w4) || w5! || w6<T11>',
    ['T8', 'T9', 'T10', 'T11'],
    ['w1', 'w2', 'w3', 'w4', 'w5', 'w6'],
  ],
  ['this parameter', 'function h1(this: T12, h2: 1) {}', ['T12'], ['h1', 'h2']],
  [
    'decorated class',
    '@dec class C3 { constructor(private c1: K1, c2: K2 = 1) {} @dec m3(c3: K3): K4 {} @dec f5: K5; m4(c4: T13): T14 {} f6: T15 }',
    ['T13', 'T14', 'T15'],
    ['K1', 'K2', 'K3', 'K4', 'K5', 'c1', 'c2', 'c3', 'c4'],
  ],
  [
    'decorated member only',
    'class C4 { constructor(c5: K6) {} @dec m5() {} m6(c6: T16) {} }',
    ['T16'],
    ['K6', 'c5', 'c6'],
  ],
  [
    'decorated parameter only',
    'class C5 { constructor(c0: K7) {} m7(@dec c7: T19): R1 {} m8(c8: T17) {} }',
    ['T17'],
    ['K7', 'T19', 'R1', 'c0', 'c7', 'c8'],
  ],
  ['no decorator', 'class C6 { constructor(c9: T18) {} }', ['T18'], ['c9']],
];

describe('normal.ts says what the writing says', () => {
  it.each(CASES)(
    '%s: the normalized tree is the writing, field for field',
    (_, source) => {
      const p = parsed(source);
      const read = compilerReadTypes(p.program);
      expect(mine(p.program, read, false)).toEqual(
        writer(p).canon(p.program, { bodies: true }),
      );
    },
  );

  it.each(CASES)(
    '%s: a name normal.ts removes is not written, a name it keeps is',
    (_, source, gone, kept) => {
      const p = parsed(source);
      const text = written(p);
      const seen = reached(p);
      const all = identifiers(p.program);
      for (const name of gone) {
        const nodes = all.filter((node) => node['name'] === name);
        expect(nodes.length, name).toBeGreaterThan(0);
        expect(
          nodes.some((node) => seen.has(node)),
          name,
        ).toBe(false);
        expect(text, name).not.toContain(`"name":"${name}"`);
      }
      for (const name of kept) {
        const nodes = all.filter((node) => node['name'] === name);
        expect(
          nodes.some((node) => seen.has(node)),
          name,
        ).toBe(true);
        expect(text, name).toContain(`"name":"${name}"`);
      }
    },
  );

  const FLAGS: Array<[string, string, string]> = [
    ['implements', 'class C7 implements I4 {}', 'implements'],
    ['abstract class', 'abstract class C8 {}', 'abstract'],
    ['accessibility', 'class C9 { private f7 = 1 }', 'accessibility'],
    ['readonly', 'class C10 { readonly f8 = 1 }', 'readonly'],
    ['override', 'class C11 extends B { override f9 = 1 }', 'override'],
    ['definite member', 'class C12 { f10!: number }', 'definite'],
    ['definite declarator', 'let v6!: number', 'definite'],
    ['optional parameter', 'function h3(h4?: 1) {}', 'optional'],
  ];

  it.each(FLAGS)(
    '%s: the flag normal.ts leaves out is not written',
    (_, source, key) => {
      const p = parsed(source);
      const flagged: Fields[] = [];
      const visit = (value: unknown) => {
        if (Array.isArray(value)) value.forEach(visit);
        else if (typeof value === 'object' && value !== null) {
          if (
            key in value &&
            value[key as never] !== null &&
            value[key as never] !== false
          )
            flagged.push(value as Fields);
          Object.values(value).forEach(visit);
        }
      };
      visit(p.program);
      expect(flagged.length).toBeGreaterThan(0);
      for (const node of flagged) expect(leftOut(node, key)).toBe(true);
      expect(written(p)).not.toContain(`"${key}":`);
    },
  );

  it('keeps the forms that look like types', () => {
    const source =
      "enum E1 { A } const enum E2 { B } namespace N1 { export const x = 1 } class C13 { constructor(private p: 1) {} f11 } import r1 = require('m'); export = r1;";
    const p = parsed(source);
    for (const item of p.program.body)
      expect(removedFromList(item)).toBe(false);
    const read = compilerReadTypes(p.program);
    expect(mine(p.program, read, false)).toEqual(
      writer(p).canon(p.program, { bodies: true }),
    );
    for (const name of ['E1', 'E2', 'N1', 'p', 'f11', 'r1'])
      expect(written(p)).toContain(`"name":"${name}"`);
  });

  it('removedFromClassBody names the type-only members of a class body and no other', () => {
    const p = parsed(
      'abstract class C { [k: string]: any; m(): void; m() {} abstract a(): void; abstract f: 1; abstract accessor g: 1; h = 1; accessor i = 1; static {} }',
    );
    const klass = p.program.body[0] as unknown as Fields;
    const members = ((klass['body'] as Fields)['body'] as Fields[]).map(
      removedFromClassBody,
    );
    expect(members).toEqual([
      true,
      true,
      false,
      true,
      true,
      true,
      false,
      false,
      false,
    ]);
  });
});

describe('the defaults that cannot be marked', () => {
  const fnsOf = (source: string) => {
    const p = parsed(source);
    const held = holders(p.program);
    const out: Fields[] = [];
    const visit = (value: unknown) => {
      if (Array.isArray(value)) value.forEach(visit);
      else if (isNode(value)) {
        if (
          value.type === 'ArrowFunctionExpression' ||
          value.type === 'FunctionExpression'
        )
          out.push(value);
        for (const [key, field] of Object.entries(value))
          if (!POSITIONS.has(key)) visit(field);
      }
    };
    visit(p.program);
    return out.map((fn) => {
      const asText = readAsText(fn as never, held.get(fn));
      const params = fn['params'] as Fields[];
      const defaults = params
        .filter((x) => x['type'] === 'AssignmentPattern')
        .map((d) => unmarkedDefault(d as never, asText) ?? 'marked');
      return { asText, defaults };
    });
  };

  it('a function read as text: a call argument (through a wrapper), a property value, an object pattern first', () => {
    expect(fnsOf('g((a = 1) => {});')[0]).toEqual({
      asText: true,
      defaults: ['read-as-text'],
    });
    expect(fnsOf('g(((a = 1) => {}) as any);')[0]?.asText).toBe(true);
    expect(fnsOf('x = { k: (a = 1) => {} };')[0]?.asText).toBe(true);
    expect(fnsOf('x = ({ a } = {}) => {};')[0]?.asText).toBe(true);
    expect(fnsOf('x = ({ a }, b = 1) => {};')[0]).toEqual({
      asText: true,
      defaults: ['read-as-text'],
    });
    expect(fnsOf('new G((a = 1) => {});')[0]?.asText).toBe(false);
    expect(fnsOf('x = { k() {} };')[0]?.asText).toBe(true);
    expect(fnsOf('x = ([a]) => {};')[0]?.asText).toBe(false);
  });

  it('a default whose target is a pattern, an anonymous function or class, and one that is marked', () => {
    expect(fnsOf('x = (n, [a] = [], { b } = {}) => {};')[0]?.defaults).toEqual([
      'pattern',
      'pattern',
    ]);
    expect(
      fnsOf(
        'x = (a = () => 1, b = function () {}, c = class {}) => {};',
      )[0]?.defaults.slice(0, 3),
    ).toEqual(['anonymous', 'anonymous', 'anonymous']);
    expect(
      fnsOf('x = (a = function n() {}, b = f(), c = class K {}) => {};')[0]
        ?.defaults,
    ).toEqual(['marked', 'marked', 'marked']);
  });

  it('holders sees through type wrappers', () => {
    const p = parsed('g((() => 1) as any satisfies unknown);');
    const held = holders(p.program);
    const call = (p.program.body[0] as unknown as Fields)[
      'expression'
    ] as Fields;
    const arrow = ((call['arguments'] as Fields[])[0] as Fields)[
      'expression'
    ] as Fields;
    const fn = arrow['expression'] as Fields;
    expect(held.get(fn)).toEqual({ parent: call, key: 'arguments' });
  });
});
