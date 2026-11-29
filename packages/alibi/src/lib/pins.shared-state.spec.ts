import {
  type Edit,
  type Files,
  go,
  history,
  project,
  type Run,
  type Seen,
} from './pins.shared-state.support';

const H = "import { describe, expect, it } from 'vitest';\n";

const spec = (body: string) => `${H}${body}\n`;

const PASS = 'expect(1).toBe(1);';

const step = (path: string, from: string, to: string): Edit[] => [
  [path, from, to],
];

const firstWrite = (shape: string, files: Files, path: string, write: string) =>
  history(`first-write-${shape}`, files, [step(path, PASS, write)]);

describe(
  'a test starts writing a binding no test wrote before, and a later test reads it',
  { timeout: 300_000 },
  () => {
    it('a spec-level let', () =>
      firstWrite(
        'let',
        {
          'src/c.spec.ts': spec(
            `let count = 0;\nit('w', () => { ${PASS} });\nit('r', () => { expect(count).toBe(0); });`,
          ),
        },
        'src/c.spec.ts',
        'count = 1;',
      ));

    it('only a module function changes: it starts writing an exported let another function returns', () =>
      history(
        'first-write-module',
        {
          's.ts':
            'export let n = 0;\nexport function get() { return n; }\nexport function touch() { return 0; }\n',
          'src/a.spec.ts': spec(
            `import { get, touch } from '../s';\nit('w', () => { touch(); });\nit('r', () => { expect(get()).toBe(0); });`,
          ),
        },
        [
          step(
            's.ts',
            'export function touch() { return 0; }',
            'export function touch() { n = 1; return 0; }',
          ),
        ],
      ));

    it('a property of an imported object', () =>
      firstWrite(
        'imported-property',
        {
          's.ts': 'export const box = { x: 0 };\n',
          'src/b.spec.ts': spec(
            `import { box } from '../s';\nit('w', () => { ${PASS} });\nit('r', () => { expect(box.x).toBe(0); });`,
          ),
        },
        'src/b.spec.ts',
        'box.x = 1;',
      ));

    it('a let declared in a describe', () =>
      firstWrite(
        'describe-let',
        {
          'src/c.spec.ts': spec(
            `describe('d', () => {\n  let count = 0;\n  it('w', () => { ${PASS} });\n  it('r', () => { expect(count).toBe(0); });\n});`,
          ),
        },
        'src/c.spec.ts',
        'count = 1;',
      ));

    it('a property of a spec-level const object', () =>
      firstWrite(
        'spec-property',
        {
          'src/e.spec.ts': spec(
            `const st = { v: 0 };\nit('w', () => { ${PASS} });\nit('r', () => { expect(st.v).toBe(0); });`,
          ),
        },
        'src/e.spec.ts',
        'st.v = 1;',
      ));

    it('a spec-level let, first written by array destructuring', () =>
      firstWrite(
        'array-pattern',
        {
          'src/c.spec.ts': spec(
            `let count = 0;\nit('w', () => { ${PASS} });\nit('r', () => { expect(count).toBe(0); });`,
          ),
        },
        'src/c.spec.ts',
        '[count] = [1];',
      ));
  },
);

describe(
  'a test assigns a binding from a function that reads the same binding',
  { timeout: 300_000 },
  () => {
    it('a spec-level let and a spec-level arrow', () =>
      history(
        'read-in-right-side-spec',
        {
          'src/r.spec.ts': spec(
            "let state = 0;\nconst next = () => state + 1;\nit('w', () => { state = 1; });\nit('r', () => { state = next(); expect(state).toBe(2); });",
          ),
        },
        [step('src/r.spec.ts', 'state = 1;', 'state = 5;')],
      ));

    it('an exported let assigned in a module function from another module function', () =>
      history(
        'read-in-right-side-module',
        {
          'src/m.ts':
            'export let total = 0;\nexport function setTotal(v: number) { total = v; }\nexport function bump() { total = add(); }\nfunction add() { return total + 1; }\n',
          'src/m.spec.ts': spec(
            "import { bump, setTotal, total } from './m';\nit('w', () => { setTotal(1); });\nit('r', () => { bump(); expect(total).toBe(2); });",
          ),
        },
        [step('src/m.spec.ts', 'setTotal(1)', 'setTotal(5)')],
      ));

    it('a destructuring assignment whose value comes from a function that reads the binding', () =>
      history(
        'read-in-right-side-pattern',
        {
          'src/r.spec.ts': spec(
            "let state = 0;\nconst next = () => state + 1;\nit('w', () => { state = 1; });\nit('r', () => { ({ state } = { state: next() }); expect(state).toBe(2); });",
          ),
        },
        [step('src/r.spec.ts', 'state = 1;', 'state = 5;')],
      ));

    it('a module function assigns an exported let from a callback that reads it', () =>
      history(
        'read-in-right-side-callback',
        {
          'src/m.ts':
            'export let total = 0;\nexport function setTotal(v: number) { total = v; }\nexport function bump() { total = [0].map(() => total + 1)[0]!; }\n',
          'src/m.spec.ts': spec(
            "import { bump, setTotal, total } from './m';\nit('w', () => { setTotal(1); });\nit('r', () => { bump(); expect(total).toBe(2); });",
          ),
        },
        [step('src/m.spec.ts', 'setTotal(1)', 'setTotal(5)')],
      ));
  },
);

const neverWrites = (shape: string, reach: string, extra = '') =>
  history(
    `write-not-reached-${shape}`,
    {
      'src/r.spec.ts': spec(
        `let count = 0;\nconst boom = (): number => { throw new Error('no'); };\nvoid boom;\n${extra}it('w', () => { count = 1; });\nit('r', () => { ${reach} expect(count).toBe(1); });`,
      ),
    },
    [
      step(
        'src/r.spec.ts',
        "it('w', () => { count = 1; });",
        "it('w', () => { count = 2; });",
      ),
    ],
  );

describe(
  'a test that reads a binding holds a write to it that never happens',
  { timeout: 300_000 },
  () => {
    it('the right side of a false &&', () =>
      neverWrites('and', 'false && (count = 5);'));

    it('the branch of a conditional not taken', () =>
      neverWrites('conditional', 'true ? 0 : (count = 5);'));

    it('an assignment whose value throws', () =>
      neverWrites('throws', 'try { count = boom(); } catch {}'));

    it('the right side of a ?? whose left side is not nullish', () =>
      neverWrites('nullish', '0 ?? (count = 5);'));

    it('the argument of an optional call to undefined', () =>
      neverWrites(
        'optional-call',
        'nothing?.(count = 5);',
        'const nothing = undefined as undefined | ((n: number) => void);\n',
      ));
  },
);

const SPEC_A = (two: string) =>
  spec(
    `it('two', () => { ${two} });\nit('three', () => { expect(3).toBe(3); });`,
  );

const IMPORTS_A = spec(
  "import './a.spec';\nit('b', () => { expect(1).toBe(1); });",
);

const toggled = (name: string, then: string, files: Files = {}) =>
  history(
    `imported-${name}`,
    {
      'src/a.spec.ts': SPEC_A('expect(2).toBe(3);'),
      'src/b.spec.ts': IMPORTS_A,
      ...files,
    },
    [
      step('src/a.spec.ts', "it('two'", "it.skip('two'"),
      step('src/a.spec.ts', "it.skip('two'", `${then}('two'`),
    ],
  );

describe(
  'a spec file imports another spec file whose test changes how it is registered',
  { timeout: 300_000 },
  () => {
    it('.skip added, then removed', () =>
      history(
        'imported-unskip',
        {
          'src/a.spec.ts': SPEC_A('expect(2).toBe(2);'),
          'src/b.spec.ts': IMPORTS_A,
        },
        [
          step('src/a.spec.ts', "it('two'", "it.skip('two'"),
          step('src/a.spec.ts', "it.skip('two'", "it('two'"),
        ],
      ));

    it('.skip turned into .fails', () => toggled('fails', 'it.fails'));

    it('.skip turned into .todo', () => toggled('todo', 'it.todo'));

    it('.skip turned into .only', () => toggled('only', 'it.only'));

    it('.skip turned into .concurrent', () =>
      toggled('concurrent', 'it.concurrent'));

    it('.skip added and removed in a spec file loaded by a dynamic import at the top level', () =>
      history(
        'imported-dynamic',
        {
          'src/a.spec.ts': SPEC_A('expect(2).toBe(2);'),
          'src/b.spec.ts': spec(
            "await import('./a.spec');\nit('b', () => { expect(1).toBe(1); });",
          ),
        },
        [
          step('src/a.spec.ts', "it('two'", "it.skip('two'"),
          step('src/a.spec.ts', "it.skip('two'", "it('two'"),
        ],
      ));

    it('.skip added and removed in a spec file reached through a plain module', () =>
      history(
        'imported-via-module',
        {
          'src/a.spec.ts': SPEC_A('expect(2).toBe(2);'),
          'src/via.ts': "import './a.spec';\nexport const via = 1;\n",
          'src/b.spec.ts': spec(
            "import { via } from './via';\nit('b', () => { expect(via).toBe(1); });",
          ),
        },
        [
          step('src/a.spec.ts', "it('two'", "it.skip('two'"),
          step('src/a.spec.ts', "it.skip('two'", "it('two'"),
        ],
      ));
  },
);

describe(
  'a test is added under a name that already exists, in a spec file another spec file imports',
  { timeout: 300_000 },
  () => {
    const THREE = "it('three', () => { expect(3).toBe(3); });";

    it('at the top level', () =>
      history(
        'same-name-top',
        {
          'src/a.spec.ts': spec(THREE),
          'src/b.spec.ts': IMPORTS_A,
        },
        [
          step(
            'src/a.spec.ts',
            THREE,
            `${THREE}\nit('three', () => { expect(3).toBe(4); });`,
          ),
        ],
      ));

    it('inside a describe, in a spec file reached through a plain module', () =>
      history(
        'same-name-describe',
        {
          'src/a.spec.ts': spec(`describe('d', () => {\n  ${THREE}\n});`),
          'src/via.ts': "import './a.spec';\nexport const via = 1;\n",
          'src/b.spec.ts': spec(
            "import { via } from './via';\nit('b', () => { expect(via).toBe(1); });",
          ),
        },
        [
          step(
            'src/a.spec.ts',
            `  ${THREE}`,
            `  ${THREE}\n  it('three', () => { expect(3).toBe(4); });`,
          ),
        ],
      ));

    it('through test instead of it, in a spec file loaded by a dynamic import at the top level', () =>
      history(
        'same-name-test-dynamic',
        {
          'src/a.spec.ts': spec(`import { test } from 'vitest';\n${THREE}`),
          'src/b.spec.ts': spec(
            "await import('./a.spec');\nit('b', () => { expect(1).toBe(1); });",
          ),
        },
        [
          step(
            'src/a.spec.ts',
            THREE,
            `${THREE}\ntest('three', () => { expect(3).toBe(4); });`,
          ),
        ],
      ));
  },
);

const LATE = 'export function late() { return 1; }\n';

const lateCall = (name: string, a: string) =>
  history(
    `scheduled-${name}`,
    {
      'src/h.ts': LATE,
      'src/t.spec.ts': spec(
        `import { late } from './h';\nit('a', () => { ${a} });\nit('b', async () => { await new Promise((r) => setTimeout(r, 40)); expect(1).toBe(1); });`,
      ),
    },
    [step('src/h.ts', 'return 1;', "throw new Error('late');")],
  );

describe(
  'a test schedules a call that runs during the next test, and the called function starts to throw',
  { timeout: 300_000 },
  () => {
    it('a timer', () => lateCall('timer', 'setTimeout(() => { late(); }, 5);'));

    it('setImmediate', () =>
      lateCall('immediate', 'setImmediate(() => { late(); });'));

    it('a promise chain the test does not await', () =>
      lateCall(
        'promise',
        'void new Promise((r) => setTimeout(r, 5)).then(() => { late(); });',
      ));
  },
);

const lateWrite = (name: string, a: string) =>
  history(
    `scheduled-write-${name}`,
    {
      'src/t.spec.ts': spec(
        `let count = 0;\nit('a', () => { ${a} });\nit('b', async () => { await new Promise((r) => setTimeout(r, 40)); expect(count).toBe(1); });`,
      ),
    },
    [
      step('src/t.spec.ts', 'count = 1;', 'count = 2;'),
      step('src/t.spec.ts', 'count = 2;', 'count = 1;'),
    ],
  );

describe(
  'a test schedules a write that lands during the next test, which reads it; the write is changed and changed back',
  { timeout: 300_000 },
  () => {
    it('a timer', () =>
      lateWrite('timer', 'setTimeout(() => { count = 1; }, 5);'));

    it('setImmediate', () =>
      lateWrite('immediate', 'setImmediate(() => { count = 1; });'));

    it('an async function the test does not await', () =>
      lateWrite(
        'async',
        'void (async () => { await new Promise((r) => setTimeout(r, 5)); count = 1; })();',
      ));
  },
);

describe(
  'a run in part that must run the file in full ends as a plain run, and so does the next',
  { timeout: 300_000 },
  () => {
    it('a new test between a writer and a reader also writes', () =>
      history(
        'new-writer-between',
        {
          'src/w.spec.ts': spec(
            "let count = 0;\nit('w', () => { count = 1; });\nit('r', () => { expect(count).toBe(1); });",
          ),
        },
        [
          step(
            'src/w.spec.ts',
            "it('r'",
            "it('mid', () => { count = 0; });\nit('r'",
          ),
        ],
      ));

    const ONE_TWO =
      "it('one', () => { expect(1).toBe(1); });\nit('two', () => { expect(2).toBe(2); });";

    it('a test of an imported spec file is renamed', () =>
      history(
        'imported-renamed',
        {
          'src/a.spec.ts': spec(ONE_TWO),
          'src/b.spec.ts': IMPORTS_A,
        },
        [step('src/a.spec.ts', "it('one'", "it('uno'")],
      ));

    it('a test of an imported spec file is wrapped in a new describe', () =>
      history(
        'imported-wrapped',
        {
          'src/a.spec.ts': spec(ONE_TWO),
          'src/b.spec.ts': IMPORTS_A,
        },
        [
          step(
            'src/a.spec.ts',
            "it('one', () => { expect(1).toBe(1); });",
            "describe('a', () => { it('one', () => { expect(1).toBe(1); }); });",
          ),
        ],
      ));

    it('a test of an imported spec file is renamed, then wrapped in a new describe, then moved within its describe', () =>
      history(
        'imported-renamed-wrapped-moved',
        {
          'src/a.spec.ts': spec(
            `describe('a', () => {\n${ONE_TWO}\nit('three', () => { expect(3).toBe(3); });\n});`,
          ),
          'src/b.spec.ts': IMPORTS_A,
        },
        [
          step('src/a.spec.ts', "it('one'", "it('uno'"),
          step(
            'src/a.spec.ts',
            "it('uno', () => { expect(1).toBe(1); });",
            "describe('inner', () => { it('uno', () => { expect(1).toBe(1); }); });",
          ),
          [
            [
              'src/a.spec.ts',
              "it('three', () => { expect(3).toBe(3); });\n",
              '',
            ],
            [
              'src/a.spec.ts',
              "describe('a', () => {\n",
              "describe('a', () => {\nit('three', () => { expect(3).toBe(3); });\n",
            ],
          ],
        ],
      ));

    it('a reader in the spec starts to read a binding another test writes', () =>
      history(
        'starts-to-read-spec',
        {
          'src/a.spec.ts': spec(
            "let count = 0;\nit('w', () => { count = 1; });\nit('r', () => { expect(0).toBe(0); });",
          ),
        },
        [step('src/a.spec.ts', 'expect(0).toBe(0)', 'expect(count).toBe(0)')],
      ));

    it('a module function a reader calls starts to read a binding another test writes', () =>
      history(
        'starts-to-read-module',
        {
          'src/s.ts':
            'export let n = 0;\nexport function setN() { n = 1; }\nexport function readN() { return 0; }\n',
          'src/b.spec.ts': spec(
            "import { readN, setN } from './s';\nit('w', () => { setN(); });\nit('r', () => { expect(readN()).toBe(0); });",
          ),
        },
        [step('src/s.ts', 'readN() { return 0; }', 'readN() { return n; }')],
      ));
  },
);

const stateOf = (r: Run, file: string) => {
  const t = r.tests[`${file} > r`];
  return t === undefined ? 'absent' : [t.status, ...t.messages].join(' :: ');
};

const today = (seen: Seen[], file: string) =>
  seen.map((s) => ({
    tool: stateOf(s.tool, file),
    plain: stateOf(s.plain, file),
  }));

const unseen = (plainFailure: string) => {
  const failed = `failed :: AssertionError: ${plainFailure} // Object.is equality`;
  return [
    { tool: 'passed', plain: 'passed' },
    { tool: 'passed', plain: failed },
    { tool: 'passed', plain: failed },
  ];
};

const recorded = (name: string, files: Files, steps: Edit[][]) =>
  history(name, files, steps, { compare: false });

describe(
  'a change through a method call or an alias is not seen: recorded as it is today',
  { timeout: 300_000 },
  () => {
    it('a spec-level const array first changed by push', async () => {
      const seen = await recorded(
        'unseen-push-first',
        {
          'src/c.spec.ts': spec(
            `const list: number[] = [];\nit('w', () => { ${PASS} });\nit('r', () => { expect(list.length).toBe(0); });`,
          ),
        },
        [step('src/c.spec.ts', PASS, 'list.push(1);')],
      );
      expect(today(seen, 'src/c.spec.ts')).toEqual(
        unseen('expected 1 to be +0'),
      );
    });

    it('a writer that already pushed to a spec-level array pushes once more', async () => {
      const seen = await recorded(
        'unseen-push-again',
        {
          'src/c.spec.ts': spec(
            "const list: number[] = [];\nit('w', () => { list.push(1); });\nit('r', () => { expect(list.length).toBe(1); });",
          ),
        },
        [step('src/c.spec.ts', 'list.push(1);', 'list.push(1); list.push(2);')],
      );
      expect(today(seen, 'src/c.spec.ts')).toEqual(
        unseen('expected 2 to be 1'),
      );
    });

    it('Object.assign on a spec-level object', async () => {
      const seen = await recorded(
        'unseen-object-assign',
        {
          'src/c.spec.ts': spec(
            `const st = { v: 0 };\nit('w', () => { ${PASS} });\nit('r', () => { expect(st.v).toBe(0); });`,
          ),
        },
        [step('src/c.spec.ts', PASS, 'Object.assign(st, { v: 1 });')],
      );
      expect(today(seen, 'src/c.spec.ts')).toEqual(
        unseen('expected 1 to be +0'),
      );
    });

    it('Map.prototype.set on a spec-level map', async () => {
      const seen = await recorded(
        'unseen-map-set',
        {
          'src/c.spec.ts': spec(
            `const m = new Map<string, number>();\nit('w', () => { ${PASS} });\nit('r', () => { expect(m.size).toBe(0); });`,
          ),
        },
        [step('src/c.spec.ts', PASS, "m.set('k', 1);")],
      );
      expect(today(seen, 'src/c.spec.ts')).toEqual(
        unseen('expected 1 to be +0'),
      );
    });

    it('push in a module function, on an exported array', async () => {
      const seen = await recorded(
        'unseen-push-module',
        {
          'src/s.ts':
            'export const list: number[] = [];\nexport function add() { return 0; }\n',
          'src/c.spec.ts': spec(
            "import { add, list } from './s';\nit('w', () => { add(); });\nit('r', () => { expect(list.length).toBe(0); });",
          ),
        },
        [step('src/s.ts', 'return 0;', 'list.push(1); return 0;')],
      );
      expect(today(seen, 'src/c.spec.ts')).toEqual(
        unseen('expected 1 to be +0'),
      );
    });

    it('a property written through a local alias of a spec-level object', async () => {
      const seen = await recorded(
        'unseen-alias',
        {
          'src/c.spec.ts': spec(
            `const shared = { x: 0 };\nit('w', () => { ${PASS} });\nit('r', () => { expect(shared.x).toBe(0); });`,
          ),
        },
        [step('src/c.spec.ts', PASS, 'const a = shared; a.x = 1;')],
      );
      expect(today(seen, 'src/c.spec.ts')).toEqual(
        unseen('expected 1 to be +0'),
      );
    });
  },
);

describe(
  'a test starts writing through a shared binding by name, and a later test reads it',
  { timeout: 300_000 },
  () => {
    it('an index of a spec-level array', () =>
      firstWrite(
        'index',
        {
          'src/c.spec.ts': spec(
            `const list: number[] = [];\nit('w', () => { ${PASS} });\nit('r', () => { expect(list[0]).toBe(undefined); });`,
          ),
        },
        'src/c.spec.ts',
        'list[0] = 1;',
      ));

    it('the length of a spec-level array', () =>
      firstWrite(
        'length',
        {
          'src/c.spec.ts': spec(
            `const list: number[] = [1];\nit('w', () => { ${PASS} });\nit('r', () => { expect(list.length).toBe(1); });`,
          ),
        },
        'src/c.spec.ts',
        'list.length = 0;',
      ));

    it('a nested property of a spec-level object', () =>
      firstWrite(
        'nested',
        {
          'src/c.spec.ts': spec(
            `const obj = { a: { b: 0 } };\nit('w', () => { ${PASS} });\nit('r', () => { expect(obj.a.b).toBe(0); });`,
          ),
        },
        'src/c.spec.ts',
        'obj.a.b = 1;',
      ));

    it('a property deleted from a spec-level object', () =>
      firstWrite(
        'delete',
        {
          'src/c.spec.ts': spec(
            `const obj: { k?: number } = { k: 1 };\nit('w', () => { ${PASS} });\nit('r', () => { expect(obj.k).toBe(1); });`,
          ),
        },
        'src/c.spec.ts',
        'delete obj.k;',
      ));

    it('a property of a spec-level object incremented', () =>
      firstWrite(
        'increment',
        {
          'src/c.spec.ts': spec(
            `const obj = { n: 0 };\nit('w', () => { ${PASS} });\nit('r', () => { expect(obj.n).toBe(0); });`,
          ),
        },
        'src/c.spec.ts',
        'obj.n++;',
      ));

    it('a property of a spec-level object assigned by ??=', () =>
      firstWrite(
        'nullish-assign',
        {
          'src/c.spec.ts': spec(
            `const obj: { k?: number } = {};\nit('w', () => { ${PASS} });\nit('r', () => { expect(obj.k).toBe(undefined); });`,
          ),
        },
        'src/c.spec.ts',
        'obj.k ??= 1;',
      ));

    it("a property written through an imported binding in another module's function", () =>
      history(
        'first-write-imported-in-module',
        {
          'src/s.ts': 'export const box = { x: 0 };\n',
          'src/t.ts':
            "import { box } from './s';\nexport function touch() { return box.x * 0; }\n",
          'src/c.spec.ts': spec(
            "import { box } from './s';\nimport { touch } from './t';\nit('w', () => { touch(); });\nit('r', () => { expect(box.x).toBe(0); });",
          ),
        },
        [
          step(
            'src/t.ts',
            'export function touch() { return box.x * 0; }',
            'export function touch() { box.x = 1; return 0; }',
          ),
        ],
      ));
  },
);

describe(
  'outside what the tool claims, recorded only',
  { timeout: 300_000 },
  () => {
    it('a test writes a spec-level let through a direct eval, and only the reader changes', async () => {
      const seen = await history(
        'eval-write',
        {
          'src/e.spec.ts': spec(
            "let count = 0;\nit('w', () => { eval('count = 1'); });\nit('r', () => { expect(count).toBe(1); });",
          ),
        },
        [
          step(
            'src/e.spec.ts',
            'expect(count).toBe(1);',
            'expect(count).toBe(1); expect(2).toBe(2);',
          ),
        ],
        {
          compare: false,
        },
      );
      expect(seen.map((s) => s.plain.totals['success'])).toEqual([
        true,
        true,
        true,
      ]);
    });

    it("with the tool every test has a location: a test that asserts its task's location is undefined fails", async () => {
      const dir = project('location', {
        'src/l.spec.ts': spec(
          "it('loc', ({ task }) => { expect(task.location).toBeUndefined(); });",
        ),
      });
      const tool = await go(dir);
      const plain = await go(dir, { plugin: false });
      expect([
        tool.tests['src/l.spec.ts > loc']?.status,
        plain.tests['src/l.spec.ts > loc']?.status,
      ]).toEqual(['failed', 'passed']);
    });
  },
);
