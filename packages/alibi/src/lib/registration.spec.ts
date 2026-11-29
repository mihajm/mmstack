import { describe as vitestDescribe, it as vitestIt } from 'vitest';
import { knownGlobals, type Options } from './forms';
import { isNode, type Node } from './normal';
import { parse } from './parse';
import {
  commonJs,
  examine,
  mockForms,
  mockTargets,
  registration,
} from './registration';
import { scope, statementAt } from './scope';

const GLOBALS: Options = { known: knownGlobals(true), runnerGlobals: true };
const IMPORTS: Options = { known: knownGlobals(false), runnerGlobals: false };
const IMPORT = "import { it, test, describe, it as check } from 'vitest';\n";
const noLocals = () => false;

function parsed(source: string, path = 'a.spec.ts') {
  const result = parse(path, source);
  if (result === undefined) throw new Error(`does not parse: ${source}`);
  return result;
}

/** The last top-level expression statement's call. */
function lastCall(source: string, path?: string) {
  const p = parsed(source, path);
  const s = scope(p);
  const statements = p.program.body as unknown as Node[];
  const last = [...statements]
    .reverse()
    .find((st) => st.type === 'ExpressionStatement');
  if (!last || !isNode(last['expression'])) throw new Error('no call');
  const at = statementAt(s, last);
  if (at === undefined) throw new Error('no statement');
  return { p, s, call: last['expression'], at };
}

function verdict(
  source: string,
  o: Options = IMPORTS,
  locals: (n: string) => boolean = noLocals,
): string {
  const { s, call, at } = lastCall(source);
  const r = examine(call, s, at, o, locals);
  if (r === undefined) return 'no root';
  if ('refused' in r) return `refused: ${r.refused}`;
  return r.kind;
}

describe('roots, by binding', () => {
  it('`it`, `test` and `describe` imported from vitest, under any local name', () => {
    expect(verdict(`${IMPORT}it('n', () => {});`)).toBe('test');
    expect(verdict(`${IMPORT}test('n', () => {});`)).toBe('test');
    expect(verdict(`${IMPORT}check('n', () => {});`)).toBe('test');
    expect(verdict(`${IMPORT}describe('n', () => {});`)).toBe('describe');
  });

  it('a global, only with runner globals (a setup file may replace it; that case is not decided)', () => {
    expect(verdict("it('n', () => {});", GLOBALS)).toBe('test');
    expect(verdict("describe('n', () => {});", GLOBALS)).toBe('describe');
    expect(verdict("it('n', () => {});", IMPORTS)).toBe(
      'refused: no root by binding',
    );
  });

  it('no root: a local, a module binding, a namespace member, a const holding a root, `suite`, another module', () => {
    const p = parsed("const g = (it: any) => it('n', () => {});");
    const arrow = (
      (p.program.body[0] as unknown as Node)['declarations'] as Node[]
    )[0]?.['init'] as Node;
    expect(
      examine(arrow['body'] as object, scope(p), 0, GLOBALS, noLocals),
    ).toEqual({ refused: 'no root by binding' });
    expect(
      verdict(
        "const it = (n: string, f: () => void) => f(); it('n', () => {});",
        GLOBALS,
      ),
    ).toBe('refused: no root by binding');
    expect(verdict("import * as v from 'vitest'; v.it('n', () => {});")).toBe(
      'no root',
    );
    expect(verdict(`${IMPORT}const t = it; t('n', () => {});`)).toBe('no root');
    expect(
      verdict("import { suite } from 'vitest'; suite('n', () => {});"),
    ).toBe('refused: no root by binding');
    expect(verdict("import { it } from 'vitest/x'; it('n', () => {});")).toBe(
      'refused: no root by binding',
    );
    expect(verdict("it('n', () => {});", GLOBALS, (n) => n === 'it')).toBe(
      'refused: no root by binding',
    );
  });

  it("a root reached inside a function stays a root by binding (where it stands is the splitter's)", () => {
    const p = parsed(`${IMPORT}function helper() { it('n', () => {}); }`);
    const s = scope(p);
    const fn = p.program.body[1] as unknown as Node;
    const stmt = ((fn['body'] as Node)['body'] as Node[])[0] as Node;
    expect(
      registration(stmt['expression'] as object, s, 1, IMPORTS, noLocals)?.kind,
    ).toBe('test');
  });
});

const TEST_LIST = [
  'only',
  'skip',
  'todo',
  'fails',
  'concurrent',
  'each([[1]])',
  'for([1])',
  'skipIf(false)',
  'runIf(true)',
];
const SUITE_LIST = [
  'only',
  'skip',
  'todo',
  'concurrent',
  'shuffle',
  'each([[1]])',
  'for([1])',
  'skipIf(false)',
  'runIf(true)',
];

describe('the callee, by a closed list', () => {
  it.each(TEST_LIST)('it.%s is a test registration', (member) => {
    expect(verdict(`${IMPORT}it.${member}('n', () => {});`)).toBe('test');
  });

  it.each(SUITE_LIST)('describe.%s is a suite registration', (member) => {
    expect(verdict(`${IMPORT}describe.${member}('n', () => {});`)).toBe(
      'describe',
    );
  });

  it('members chain: it.only.each(t), it.skipIf(c).concurrent', () => {
    expect(verdict(`${IMPORT}it.only.each([1])('n', () => {});`)).toBe('test');
    expect(
      verdict(`${IMPORT}it.skipIf(false).concurrent('n', () => {});`),
    ).toBe('test');
    expect(verdict(`${IMPORT}describe.only.each([1])('n', () => {});`)).toBe(
      'describe',
    );
  });

  it('nothing follows each(...) or for(...): what they return has no member', () => {
    expect(verdict(`${IMPORT}it.each([1]).only('n', () => {});`)).toBe(
      'refused: chain: a member after each',
    );
    expect(verdict(`${IMPORT}describe.for([1]).skip('n', () => {});`)).toBe(
      'refused: chain: a member after for',
    );
  });

  it('`sequential` is on neither list: vitest 5.1.0 has no such member', () => {
    expect(verdict(`${IMPORT}it.sequential('n', () => {});`)).toBe(
      'refused: chain: sequential',
    );
    expect(verdict(`${IMPORT}describe.sequential('n', () => {});`)).toBe(
      'refused: chain: sequential',
    );
  });

  it('every member the installed runner carries that is not on the list is refused', () => {
    const own = (x: object) => Object.getOwnPropertyNames(x).sort();
    const names = (list: string[]) =>
      list.map((l) => /^[a-zA-Z]+/.exec(l)?.[0]);
    const testOff = own(vitestIt).filter((m) => !names(TEST_LIST).includes(m));
    const suiteOff = own(vitestDescribe).filter(
      (m) => !names(SUITE_LIST).includes(m),
    );
    expect(testOff).toEqual([
      'afterAll',
      'afterEach',
      'aroundAll',
      'aroundEach',
      'beforeAll',
      'beforeEach',
      'describe',
      'extend',
      'fn',
      'length',
      'name',
      'override',
      'prototype',
      'scoped',
      'suite',
    ]);
    expect(suiteOff).toEqual(['fn', 'length', 'name', 'prototype']);
    for (const m of testOff) {
      expect(verdict(`${IMPORT}it.${m}('n', () => {});`), m).toMatch(
        /^refused/,
      );
      expect(verdict(`${IMPORT}it.${m}(() => {});`), m).toMatch(/^refused/);
    }
    for (const m of suiteOff)
      expect(verdict(`${IMPORT}describe.${m}('n', () => {});`), m).toMatch(
        /^refused/,
      );
  });

  it('a calling member must be called, another member must not be', () => {
    expect(verdict(`${IMPORT}it.each('n', () => {});`)).toBe(
      'refused: chain: each not called',
    );
    expect(verdict(`${IMPORT}it.only(1)('n', () => {});`)).toBe(
      'refused: chain: only called',
    );
    expect(verdict(`${IMPORT}it()('n', () => {});`)).toBe(
      'refused: chain: a call after no calling member',
    );
    expect(verdict(`${IMPORT}it['only']('n', () => {});`)).toBe(
      'refused: chain: a computed, optional or private member',
    );
    expect(verdict(`${IMPORT}it?.('n', () => {});`)).toBe('no root');
    expect(verdict(`${IMPORT}it.only?.('n', () => {});`)).toBe('no root');
    expect(verdict(`${IMPORT}it.each\`a\`('n', () => {});`)).toBe('no root');
  });
});

describe('the arguments', () => {
  it('the function is never the first argument: vitest takes it as the name', () => {
    for (const shape of [
      'it(() => {});',
      'describe(() => {});',
      'it.skip(() => {});',
      'it(() => {}, 5000);',
      'it.each([1])(() => {});',
    ])
      expect(verdict(`${IMPORT}${shape}`), shape).toBe(
        'refused: arguments: not one function in its place',
      );
  });

  it('exactly one function, last, or last but one before a number literal', () => {
    expect(verdict(`${IMPORT}it('n', () => {}, 5000);`)).toBe('test');
    expect(verdict(`${IMPORT}it('n', { timeout: 5000 }, () => {});`)).toBe(
      'test',
    );
    expect(verdict(`${IMPORT}it('n', async function named() {});`)).toBe(
      'test',
    );
    expect(verdict(`${IMPORT}it('n');`)).toBe(
      'refused: arguments: not one function in its place',
    );
    expect(verdict(`${IMPORT}it('n', () => {}, () => {});`)).toBe(
      'refused: arguments: not one function in its place',
    );
    expect(verdict(`${IMPORT}it('n', () => {}, 'x');`)).toBe(
      'refused: arguments: not one function in its place',
    );
    expect(verdict(`${IMPORT}it('n', () => {}, -1);`)).toBe(
      'refused: arguments: not one function in its place',
    );
    expect(verdict(`${IMPORT}const f = () => {}; it('n', f);`)).toBe(
      'refused: arguments: not one function in its place',
    );
    expect(
      verdict(`${IMPORT}const a = ['n', () => {}] as const; it(...a);`),
    ).toBe('refused: spread argument');
  });

  it("every other argument is plain, the chain's included", () => {
    expect(verdict(`${IMPORT}const name = 'n'; it(name, () => {});`)).toBe(
      'test',
    );
    expect(verdict(`${IMPORT}it(later, () => {}); const later = 'n';`)).toBe(
      'refused: an argument that is not plain',
    );
    expect(
      verdict(`${IMPORT}const cases = [[1]]; it.each(cases)('n', () => {});`),
    ).toBe('refused: an argument that is not plain');
    expect(verdict(`${IMPORT}it(String(1), () => {});`)).toBe(
      'refused: an argument that is not plain',
    );
    expect(verdict(`${IMPORT}it.skipIf(process.env.CI)('n', () => {});`)).toBe(
      'refused: an argument that is not plain',
    );
  });

  it('a template-literal name: with a constant part taken; with a let part, a later constant or a call refused', () => {
    expect(
      verdict(`${IMPORT}const k = 'x'; it(\`row \${k} \${1 + 1}\`, () => {});`),
    ).toBe('test');
    expect(verdict(`${IMPORT}let k = 'x'; it(\`row \${k}\`, () => {});`)).toBe(
      'refused: an argument that is not plain',
    );
    expect(
      verdict(`${IMPORT}it(\`row \${later}\`, () => {}); const later = 'x';`),
    ).toBe('refused: an argument that is not plain');
    expect(verdict(`${IMPORT}it(\`row \${String(1)}\`, () => {});`)).toBe(
      'refused: an argument that is not plain',
    );
  });

  it('conditions: the atoms of the plain verdicts of rest, each once', () => {
    const { s, call, at } = lastCall(
      `${IMPORT}import { p, q } from './m'; it.each([[p]])(\`\${p} \${q}\`, () => {});`,
    );
    expect(registration(call, s, at, IMPORTS, noLocals)?.conditions).toEqual([
      { k: 'settled', from: './m' },
      { k: 'primitive', from: './m', name: 'p' },
      { k: 'primitive', from: './m', name: 'q' },
    ]);
  });

  it('at comes from the caller: infinite in a suite body takes a constant declared later', () => {
    const p = parsed(
      `${IMPORT}describe('s', () => { it(later, () => {}); }); const later = 'n';`,
    );
    const s = scope(p);
    const suite = (p.program.body[1] as unknown as Node)['expression'] as Node;
    const body = ((suite['arguments'] as Node[])[1] as Node)['body'] as Node;
    const inner = ((body['body'] as Node[])[0] as Node)['expression'] as object;
    expect(
      registration(inner, s, Number.POSITIVE_INFINITY, IMPORTS, noLocals)?.kind,
    ).toBe('test');
    expect(registration(inner, s, 1, IMPORTS, noLocals)).toBeUndefined();
    expect(verdict(`${IMPORT}it(later, () => {}); const later = 'n';`)).toBe(
      'refused: an argument that is not plain',
    );
  });

  it('a header that makes the runner throw while it collects stays a registration (no rule change)', () => {
    expect(verdict(`${IMPORT}it({ toString: 1 }, () => {});`)).toBe('test');
    expect(verdict(`${IMPORT}it.each({ a: 1 })('row', () => {});`)).toBe(
      'test',
    );
    expect(
      verdict(`${IMPORT}it('tagged', { tags: ['nope'] }, () => {});`),
    ).toBe('test');
  });

  it('gives the callee as written, the callback, and the rest in source order', () => {
    const { s, call, at } = lastCall(`${IMPORT}it.for([2])('n', () => {}, 9);`);
    const r = registration(call, s, at, IMPORTS, noLocals);
    expect(r?.callee).toBe((call as Node)['callee']);
    expect(r?.callback).toBe(((call as Node)['arguments'] as Node[])[1]);
    expect(r?.rest.map((x) => (x as Node).type)).toEqual([
      'ArrayExpression',
      'Literal',
      'Literal',
    ]);
  });
});

describe('the phase-1 facts that settled needs', () => {
  const mocks = (source: string) => {
    const p = parsed(source);
    const { targets, unreadable } = mockTargets(p, scope(p));
    return { targets, unreadable };
  };

  it('the mock targets of a file', () => {
    expect(
      mocks(
        "import { vi } from 'vitest'; vi.mock('./m', () => ({})); vi.doMock(`./n`); vi.fn();",
      ),
    ).toEqual({ targets: ['./m', './n'], unreadable: false });
    expect(mocks("vi.mock('./g');")).toEqual({
      targets: ['./g'],
      unreadable: false,
    });
    expect(mocks("import { vi as v } from 'vitest'; v.mock('./a');")).toEqual({
      targets: ['./a'],
      unreadable: false,
    });
    expect(mocks("import * as t from 'vitest'; t.vi.mock('./b');")).toEqual({
      targets: ['./b'],
      unreadable: false,
    });
    expect(
      mocks("import { vitest } from 'vitest'; vitest.mock('./c');"),
    ).toEqual({ targets: ['./c'], unreadable: false });
  });

  it('a mock whose target cannot be read', () => {
    expect(
      mocks("import { vi } from 'vitest'; const p = './m'; vi.mock(p);")
        .unreadable,
    ).toBe(true);
    expect(
      mocks("import { vi } from 'vitest'; vi.mock(import(p));").unreadable,
    ).toBe(true);
    expect(
      mocks("import { vi } from 'vitest'; vi['mock']('./m');").unreadable,
    ).toBe(true);
    expect(
      mocks("import { vi } from 'vitest'; const m = vi.mock; m('./m');")
        .unreadable,
    ).toBe(true);
    expect(
      mocks("import { vi } from 'vitest'; const w = vi; w.mock('./m');")
        .unreadable,
    ).toBe(true);
    expect(mocks("const vi = { mock() {} }; vi.mock('./m');")).toEqual({
      targets: [],
      unreadable: false,
    });
  });

  it('whether a file is CommonJS', () => {
    const cjs = (source: string, path: string) => {
      const p = parsed(source, path);
      return commonJs(p, scope(p));
    };
    expect(cjs('export const a = 1;', 'a.cjs')).toBe(true);
    expect(cjs('export const a = 1;', 'a.cts')).toBe(true);
    expect(cjs('module.exports = { a: 1 };', 'a.js')).toBe(true);
    expect(cjs("const x = require('x');", 'a.ts')).toBe(true);
    expect(cjs("import type { T } from 'm'; exports.a = 1;", 'a.ts')).toBe(
      true,
    );
    expect(cjs("import { a } from 'm'; exports.b = a;", 'a.ts')).toBe(true);
    expect(cjs('const a = 1;', 'a.js')).toBe(false);
    expect(cjs('const module = { exports: 1 }; module.exports;', 'a.js')).toBe(
      false,
    );
  });

  const F = "() => ({ x: 'mocked' })";
  const V = "import { vi } from 'vitest';\n";
  const MEASURED: Array<
    [string, string, { targets: string[]; unreadable: boolean }]
  > = [
    [
      'vi.mock(path)',
      `${V}vi.mock('./m');`,
      { targets: ['./m'], unreadable: false },
    ],
    [
      'vi.mock(path, factory)',
      `${V}vi.mock('./m', ${F});`,
      { targets: ['./m'], unreadable: false },
    ],
    [
      'vi.mock(import(path), factory)',
      `${V}vi.mock(import('./m'), ${F});`,
      { targets: ['./m'], unreadable: false },
    ],
    [
      'vi.mock(await import(path), factory)',
      `${V}vi.mock(await import('./m'), ${F});`,
      { targets: ['./m'], unreadable: false },
    ],
    [
      'vi.mock(import(path) as T), vi.doMock(await import(path))',
      `${V}vi.mock(import('./m') as any, ${F}); it('t', async () => { vi.doMock(await import('./n'), ${F}); });`,
      { targets: ['./m', './n'], unreadable: false },
    ],
    [
      'vi.doMock',
      `${V}vi.doMock('./m', ${F});`,
      { targets: ['./m'], unreadable: false },
    ],
    [
      'a template literal',
      `${V}vi.mock(\`./m\`, ${F});`,
      { targets: ['./m'], unreadable: false },
    ],
    [
      'a template literal with a part',
      `${V}const d = '.'; vi.mock(\`\${d}/m\`, ${F});`,
      { targets: [], unreadable: true },
    ],
    [
      'a variable',
      `${V}const p = './m'; vi.mock(p, ${F});`,
      { targets: [], unreadable: true },
    ],
    [
      'a target from vi.hoisted',
      `${V}const { p } = vi.hoisted(() => ({ p: './m' })); vi.mock(p, ${F});`,
      { targets: [], unreadable: true },
    ],
    [
      'vitest.mock',
      `import { vitest } from 'vitest';\nvitest.mock('./m', ${F});`,
      { targets: ['./m'], unreadable: false },
    ],
    [
      'a namespace import',
      `import * as t from 'vitest';\nt.vi.mock('./m', ${F});`,
      { targets: ['./m'], unreadable: false },
    ],
    [
      'an alias',
      `${V}const v = vi; v.mock('./m', ${F});`,
      { targets: [], unreadable: true },
    ],
    [
      'vi destructured',
      `${V}const { mock } = vi; mock('./m', ${F});`,
      { targets: [], unreadable: true },
    ],
    [
      'inside a function',
      `${V}function setup() { vi.mock('./m', ${F}); }`,
      { targets: ['./m'], unreadable: false },
    ],
    [
      'inside a describe',
      `${V}describe('d', () => { vi.mock('./m', ${F}); });`,
      { targets: ['./m'], unreadable: false },
    ],
    [
      'inside a test',
      `${V}it('t', () => { vi.doMock('./m', ${F}); });`,
      { targets: ['./m'], unreadable: false },
    ],
    [
      'a setup file',
      `${V}vi.mock('../m2', ${F});`,
      { targets: ['../m2'], unreadable: false },
    ],
    [
      'the global vi',
      `vi.mock('./m', ${F});`,
      { targets: ['./m'], unreadable: false },
    ],
    [
      'a computed member',
      `${V}vi['mock']('./m', ${F});`,
      { targets: [], unreadable: true },
    ],
    [
      'a computed namespace member',
      `import * as t from 'vitest';\nt['vi'].mock('./m', ${F});`,
      { targets: [], unreadable: true },
    ],
    [
      'vi read off globalThis',
      `(globalThis as any).vi?.mock('./m', ${F});`,
      { targets: [], unreadable: true },
    ],
    [
      'vitest imported at run time',
      `const w = await import('vitest'); w.vi.mock('./m', ${F});`,
      { targets: [], unreadable: true },
    ],
    [
      'vitest required',
      `const w = require('vitest'); w.vi.mock('./m', ${F});`,
      { targets: [], unreadable: true },
    ],
    [
      'vitest by import =',
      `import w = require('vitest'); w.vi.mock('./m', ${F});`,
      { targets: [], unreadable: true },
    ],
    [
      'vi re-exported by name',
      `export { vi as helperVi } from 'vitest';`,
      { targets: [], unreadable: true },
    ],
    [
      'vitest re-exported whole',
      `export * from 'vitest';`,
      { targets: [], unreadable: true },
    ],
    [
      'another module import is no mocker',
      `import { vi } from './not-vitest'; vi.mock('./m');`,
      { targets: [], unreadable: false },
    ],
    [
      'a local vi is no mocker',
      `const vi = { mock(p: string) { return p; } }; vi.mock('./m');`,
      { targets: [], unreadable: false },
    ],
    [
      'other members of vi are read freely',
      `${V}vi.fn(); vi.spyOn(console, 'log'); vi.unmock('./u');`,
      { targets: [], unreadable: false },
    ],
    [
      'a member named like the mocker elsewhere',
      `const o = { mock() {} }; o.mock('./m');`,
      { targets: [], unreadable: false },
    ],
    [
      'a dynamic import of something else',
      `const w = await import('./other');`,
      { targets: [], unreadable: false },
    ],
    [
      'a require of something else',
      `const w = require('./other');`,
      { targets: [], unreadable: false },
    ],
    [
      'a re-export of something else',
      `export * from './other'; export { a } from './other';`,
      { targets: [], unreadable: false },
    ],
    [
      'import = of something else',
      `import w = require('./other');`,
      { targets: [], unreadable: false },
    ],
    [
      'a mock with no argument',
      `${V}vi.mock();`,
      { targets: [], unreadable: true },
    ],
    [
      'a mock passed on',
      `${V}const m = vi.mock; m('./m');`,
      { targets: [], unreadable: true },
    ],
    [
      'two mocks in order',
      `${V}vi.mock('./a'); vi.doMock("./b");`,
      { targets: ['./a', './b'], unreadable: false },
    ],
    [
      'a mock through a type wrapper',
      `${V}(vi as any).mock('./m');`,
      { targets: [], unreadable: true },
    ],
    [
      'vitest imported at run time, then destructured',
      `const w = await import('vitest'); const { vi: v } = w; v.mock('./m');`,
      { targets: [], unreadable: true },
    ],
    [
      'a call of another name with vitest',
      `const w = load('vitest');`,
      { targets: [], unreadable: false },
    ],
    [
      'vi read off globalThis by a computed member',
      `(globalThis as any)['vi'].mock('./m');`,
      { targets: [], unreadable: true },
    ],
    [
      'a target that is a number',
      `${V}vi.mock(1);`,
      { targets: [], unreadable: true },
    ],
    [
      'a target that is null',
      `${V}vi.mock(null);`,
      { targets: [], unreadable: true },
    ],
    [
      'a member vi of another vitest import',
      `import { expect } from 'vitest';\nexpect.vi.mock('./m');`,
      { targets: [], unreadable: false },
    ],
    [
      'the mocker passed as an argument after a string',
      `${V}f('./m', vi.mock);`,
      { targets: [], unreadable: true },
    ],
    [
      'the mocker called with new',
      `${V}new vi.mock('./m');`,
      { targets: [], unreadable: true },
    ],
    [
      'the namespace passed on',
      `import * as t from 'vitest';\nconst w = t; w.vi.mock('./m');`,
      { targets: [], unreadable: true },
    ],
    [
      'the namespace read by a computed member',
      `import * as t from 'vitest';\nt[k].mock('./m');`,
      { targets: [], unreadable: true },
    ],
    [
      'other members of the namespace are read freely',
      `import * as t from 'vitest';\nt.expect(1); t.vi.fn();`,
      { targets: [], unreadable: false },
    ],
    [
      'a mock of a string with an expression wrapper',
      `${V}vi.mock('./m' as string);`,
      { targets: ['./m'], unreadable: false },
    ],
  ];

  it.each(MEASURED)('mock form: %s', (_, source, expected) => {
    expect(mocks(source)).toEqual(expected);
  });

  const both = (source: string) => {
    const p = parsed(source);
    return mockTargets(p, scope(p));
  };
  type Expected = {
    targets: string[];
    unreadable: boolean;
    reachable: boolean;
  };
  const none: Expected = { targets: [], unreadable: false, reachable: false };
  const flagged: Expected = { targets: [], unreadable: true, reachable: true };
  const outside: Expected = { targets: [], unreadable: false, reachable: true };
  const DIRECT: Array<[string, string, Expected]> = [
    [
      '1: the imported vi passed on',
      "import { vi } from 'vitest'; export const kit = { vi };",
      flagged,
    ],
    [
      '1: the imported vi aliased',
      "import { vi } from 'vitest'; const v = vi;",
      flagged,
    ],
    [
      '1: the imported vi destructured',
      "import { vi } from 'vitest'; const { mock } = vi;",
      flagged,
    ],
    [
      '1: the imported vi spread',
      "import { vi } from 'vitest'; f({ ...vi });",
      flagged,
    ],
    [
      '1: the imported vi exported',
      "import { vi } from 'vitest'; export { vi };",
      flagged,
    ],
    ['1: the global vi passed on', 'f(vi);', flagged],
    [
      '1: the global vitest used as a value',
      'export const v = vitest;',
      flagged,
    ],
    [
      '1: the global vitest is a holder',
      "vitest.mock('./m');",
      { targets: ['./m'], unreadable: false, reachable: false },
    ],
    [
      '1: the namespace passed on',
      "import * as V from 'vitest'; export const ns = V;",
      flagged,
    ],
    [
      '1: the namespace read by another name',
      "import * as V from 'vitest'; V.expect(1);",
      none,
    ],
    [
      '1: import.meta.vitest read as the namespace',
      "(import.meta as any).vitest.vi.mock('./m');",
      { targets: ['./m'], unreadable: false, reachable: true },
    ],
    [
      '1: import.meta.vitest read by another name',
      '(import.meta as any).vitest.expect(1);',
      outside,
    ],
    [
      '1: import.meta.vitest passed on',
      'export const ns = (import.meta as any).vitest;',
      flagged,
    ],
    [
      '2: vitest imported at run time',
      "const w = await import('vitest');",
      flagged,
    ],
    ['2: vitest re-exported', "export { vi as hv } from 'vitest';", flagged],
    [
      '3: vi.unmock passed on',
      "import { vi } from 'vitest'; export const u = vi.unmock;",
      flagged,
    ],
    [
      '3: vi.mock passed on',
      "import { vi } from 'vitest'; export const m = vi.mock;",
      flagged,
    ],
    [
      '3: a mock of a path it cannot read',
      "import { vi } from 'vitest'; vi.mock(p);",
      flagged,
    ],
    [
      '3: vi.importActual of the module the file mocks',
      "import { vi } from 'vitest'; vi.mock('./m', async () => ({ ...(await vi.importActual('./m')) }));",
      { targets: ['./m'], unreadable: false, reachable: false },
    ],
    [
      '3: vi.importActual of another module',
      "import { vi } from 'vitest'; await vi.importActual('./other');",
      flagged,
    ],
    [
      '3: vi.importMock of a path it cannot read',
      "import { vi } from 'vitest'; await vi.importMock(p);",
      flagged,
    ],
    ['4: globalThis.vi', "(globalThis as any).vi.mock('./m');", flagged],
    ["4: globalThis['vitest']", "(globalThis as any)['vitest'];", flagged],
    [
      '4: global.__vitest_mocker__',
      "(global as any).__vitest_mocker__.queueMock('./m', 'a', () => ({}));",
      flagged,
    ],
    ['4: self.__vitest_index__', '(self as any).__vitest_index__;', flagged],
    ['4: window.vi', '(window as any).vi;', flagged],
    [
      '4: a self link written out',
      "(globalThis as any).globalThis.vi.mock('./m');",
      flagged,
    ],
    [
      '4: one of the four names destructured off the global object',
      'const { vi: m } = globalThis as any;',
      flagged,
    ],
    [
      '4: the bare __vitest_mocker__',
      "__vitest_mocker__.queueMock('./m', 'a', () => ({}));",
      flagged,
    ],
    ['4: the bare __vitest_index__', '__vitest_index__.vi;', flagged],
    [
      '5: vi.stubGlobal of vi',
      "import { vi } from 'vitest'; vi.stubGlobal('vi', {});",
      flagged,
    ],
    [
      '5: vi.stubGlobal of vitest',
      "import { vi } from 'vitest'; vi.stubGlobal('vitest', {});",
      flagged,
    ],
    [
      '5: vi.stubGlobal of a name it cannot read',
      "import { vi } from 'vitest'; vi.stubGlobal(name, {});",
      flagged,
    ],
    [
      '5: vi.stubGlobal of anything else',
      "import { vi } from 'vitest'; vi.stubGlobal('fetch', f);",
      none,
    ],
  ];

  it.each(DIRECT)('the flag: %s', (_, source, expected) => {
    expect(both(source)).toEqual(expected);
  });

  const LEFT: Array<[string, string, Expected]> = [
    [
      'this.vitest read in a class',
      'export class R { run(this: any) { return this.vitest.config.root; } }',
      outside,
    ],
    [
      'a parameter read as .vitest',
      'export const f = (input: any) => input.vitest;',
      outside,
    ],
    [
      'a member chain of a project import',
      "import { WORDS } from './words'; WORDS.environment.vitest.say();",
      outside,
    ],
    [
      'a package import read as .vi',
      "import { kit } from 'test-kit'; kit.vi.mock('./m');",
      outside,
    ],
    [
      'vi destructured off a value',
      "import { kit } from 'test-kit'; const { vi: m } = kit; m.mock('./m');",
      outside,
    ],
    [
      'a member vi of another vitest import',
      "import { expect } from 'vitest'; expect.vi.mock('./m');",
      outside,
    ],
    ['the global object passed to a call', 'f(globalThis);', outside],
    [
      'the global object bound to a name',
      'const g = globalThis as any; g[k];',
      outside,
    ],
    [
      'the global object bound and read by spelled names',
      'const g = globalThis as { ngDevMode?: unknown }; g.ngDevMode = 1;',
      none,
    ],
    [
      'the global object destructured without one of the four names',
      'const { ...all } = globalThis as any;',
      outside,
    ],
    [
      'the global object destructured by harmless names',
      'const { process: node } = globalThis as any;',
      none,
    ],
    [
      'the global object read with a computed key',
      "const k = 'vi'; (globalThis as any)[k];",
      outside,
    ],
    [
      'the global object read by reflection',
      "Reflect.get(globalThis, 'v' + 'i');",
      outside,
    ],
    [
      'Object.defineProperty with a spelled key',
      "Object.defineProperty(window, 'matchMedia', { value: 1 });",
      none,
    ],
    ['eval', "(0, eval)('1');", outside],
    ['Function called', "new Function('return 1')();", outside],
    [
      'a constructor member called',
      "[].constructor.constructor('return 1')();",
      outside,
    ],
    ['a constructor member handed on', 'const C = a.constructor;', outside],
    [
      'a constructor member read by name',
      'const n = a.constructor.name;',
      none,
    ],
    [
      'import.meta taken apart',
      'const { vitest: ns } = import.meta as any;',
      outside,
    ],
    ['import.meta passed on', 'f(import.meta);', outside],
    ['import.meta.url', 'const u = import.meta.url;', none],
    [
      'vi.stubGlobal of a builtin the wide reading relies on',
      "import { vi } from 'vitest'; vi.stubGlobal('Reflect', {});",
      outside,
    ],
    [
      'vi.stubGlobal passed on',
      "import { vi } from 'vitest'; export const s = vi.stubGlobal;",
      outside,
    ],
    [
      'a dynamic import of a specifier it does not spell',
      'const w = await import(name);',
      outside,
    ],
    ['a builtin replaced', 'Object.defineProperty = f;', outside],
    [
      'types that name the global object',
      "type G = typeof globalThis; let w: Window['vi']; declare const g: typeof global; let f: typeof eval;",
      none,
    ],
    [
      'harmless uses of the global object',
      "globalThis.fetch = f; globalThis['y'] = 2; typeof window; window?.addEventListener('x', f); a instanceof Function; typeof eval;",
      none,
    ],
  ];

  it.each(LEFT)(
    'out of the flag, in reachable or in neither: %s',
    (_, source, expected) => {
      expect(both(source)).toEqual(expected);
    },
  );

  it('which mocks look for a __mocks__ file, and whether one registers while the file runs', () => {
    const forms = (source: string) => {
      const p = parsed(source);
      return mockForms(p, scope(p));
    };
    expect(
      forms(
        `${V}vi.mock('./a'); vi.mock('./b', ${F}); vi.mock('./c', function () { return {}; }); vi.mock('./d', { spy: true }); vi.mock(import('./e')); vi.mock('./f', factory);`,
      ),
    ).toEqual({ redirects: ['./a', './d', './e', './f'], late: false });
    expect(
      forms(
        `${V}vi.mock(await import('./a')); vi.mock(await import('./b'), ${F});`,
      ),
    ).toEqual({ redirects: ['./a'], late: false });
    expect(forms(`${V}vi.doMock('./a');`)).toEqual({
      redirects: [],
      late: true,
    });
    expect(forms(`${V}it('t', () => { vi.doMock('./a', ${F}); });`)).toEqual({
      redirects: [],
      late: true,
    });
    expect(forms(`${V}vi.unmock('./a'); vi.fn();`)).toEqual({
      redirects: [],
      late: false,
    });
  });

  it('a JSX tag that names vi or module is a use of it', () => {
    const p = parsed('const a = <vi.mock />;', 'a.tsx');
    expect(mockTargets(p, scope(p))).toEqual({
      targets: [],
      unreadable: true,
      reachable: true,
    });
    expect(cjs('export const a = <module.x />;', 'a.tsx')).toBe(true);
    expect(cjs('export const a = <module />;', 'a.tsx')).toBe(false);
  });

  it('mock form: vi as the object of a with statement (a script)', () => {
    const p = parsed("with (vi) { mock('./m'); }", 'a.js');
    expect(mockTargets(p, scope(p))).toEqual({
      targets: [],
      unreadable: true,
      reachable: true,
    });
  });

  const cjs = (source: string, path: string) => {
    const p = parsed(source, path);
    return commonJs(p, scope(p));
  };

  const COMMONJS: Array<[string, string, string, boolean]> = [
    [
      'module.exports in a .js file',
      'module.exports = { x: 1 };',
      'a.js',
      true,
    ],
    ['exports.x in a .js file', 'exports.x = 1;', 'a.js', true],
    ['require only', "require('./side.cjs');", 'a.js', true],
    ['a .cjs file', 'const x = 1;', 'a.cjs', true],
    ['a .cts file', 'const x = 1;', 'a.cts', true],
    [
      'a .js file with an import and module.exports',
      "import { y } from './p.js'; module.exports = { y };",
      'a.js',
      true,
    ],
    [
      'a .ts file with an export and module.exports',
      'export const z = 1; module.exports.x = 0;',
      'a.ts',
      true,
    ],
    ['a use of another global', 'export const a = process.env;', 'a.ts', false],
    [
      'an ES module',
      "import { y } from './p.js'; export const z = y;",
      'a.ts',
      false,
    ],
    [
      'a local module binding',
      'const module = { exports: 1 }; export const z = module.exports;',
      'a.ts',
      false,
    ],
    [
      'a property named module',
      'const o = { module: 1 }; export const z = o.module;',
      'a.ts',
      false,
    ],
  ];

  it.each(COMMONJS)('commonJs: %s', (_, source, path, expected) => {
    expect(cjs(source, path)).toBe(expected);
  });
});
