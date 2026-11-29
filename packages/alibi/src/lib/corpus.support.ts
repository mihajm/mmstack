import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { Writable } from 'node:stream';
import { createVitest } from 'vitest/node';
import type { JsonTestResults } from 'vitest/node';
import type * as Plugin from './plugin';
import type * as RunModule from './run';
import type * as WhyModule from './why';

const MODULES = resolve(import.meta.dirname, '../../../../node_modules');
const ROOT =
  process.env['ALIBI_CORPUS_DIR'] ?? '/private/tmp/alibi-v1-prove/projects';
const PLUGIN =
  process.env['ALIBI_CORPUS_PLUGIN'] ??
  resolve(import.meta.dirname, 'plugin.ts');

const { alibi } = (await import(PLUGIN)) as typeof Plugin;
const { Session } = (await import(
  resolve(dirname(PLUGIN), 'run.ts')
)) as typeof RunModule;
const { whyText } = (await import(
  resolve(dirname(PLUGIN), 'why.ts')
)) as typeof WhyModule;

export type Files = Record<string, string>;

/** A text edit of one file; an empty `from` writes the whole file. */
export type Change = readonly [path: string, from: string, to: string];

export type Test = { status: string; messages: string[] };

export type Out = {
  code: number | string | undefined;
  tests: Record<string, Test>;
  cached: Set<string>;
  out: string;
};

export function project(name: string, files: Files): string {
  mkdirSync(ROOT, { recursive: true });
  const dir = realpathSync(mkdtempSync(join(ROOT, `${name}-`)));
  mkdirSync(join(dir, 'node_modules'));
  for (const n of readdirSync(MODULES))
    if (!n.startsWith('.') || n === '.bin' || n === '.pnpm')
      symlinkSync(join(MODULES, n), join(dir, 'node_modules', n));
  write(dir, { 'package.json': '{ "type": "module" }\n', ...files });
  return dir;
}

function write(dir: string, files: Files) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

export function apply(dir: string, [path, from, to]: Change) {
  if (from === '') return write(dir, { [path]: to });
  const text = readFileSync(join(dir, path), 'utf8');
  if (!text.includes(from)) throw new Error(`${path} holds no ${from}`);
  writeFileSync(join(dir, path), text.replace(from, to));
}

const STACK = /^\s+at |^\s*❯ /;

const messagesOf = (dir: string, ms: readonly string[] | null | undefined) =>
  (ms ?? []).map((m) =>
    m
      .split('\n')
      .filter((l) => !STACK.test(l))
      .join('\n')
      .replaceAll(dir, '<dir>')
      .trim(),
  );

let runs = 0;

/** One run of the project, with the tool or without it; every file the run writes stays beside the folder. */
export async function go(
  dir: string,
  o: { plugin: boolean; wholeFile?: string[] },
): Promise<Out> {
  const n = ++runs;
  let out = '';
  const sink = new Writable({
    write(chunk, _e, done) {
      out += String(chunk);
      done();
    },
  });
  const json = `${dir}.r${n}.json`;
  const exitCode = process.exitCode;
  process.exitCode = undefined;
  const v = await createVitest(
    {
      root: dir,
      config: false,
      watch: false,
      reporters: ['default', 'json'],
      outputFile: { json },
    },
    {
      plugins: o.plugin ? [alibi({ wholeFile: o.wholeFile ?? [] })] : [],
      cacheDir: `${dir}.vite${n}`,
      logLevel: 'silent',
      test: {
        include: ['**/*.spec.ts'],
        fsModuleCache: false,
        pool: 'forks',
        maxWorkers: 4,
      },
    },
    { stdout: sink, stderr: sink },
  );
  let code: Out['code'];
  try {
    await v.start([]);
  } finally {
    await v.close();
    code = process.exitCode ?? 0;
    process.exitCode = exitCode;
  }
  writeFileSync(`${dir}.r${n}.out.txt`, out);
  const tests: Record<string, Test> = {};
  const cached = new Set<string>();
  if (existsSync(json)) {
    const r = JSON.parse(readFileSync(json, 'utf8')) as JsonTestResults;
    for (const f of r.testResults) {
      const file = f.name.slice(dir.length + 1);
      if (f.message !== '')
        tests[`${file} (file)`] = {
          status: f.status,
          messages: messagesOf(dir, [f.message]),
        };
      for (const a of f.assertionResults) {
        const name = `${file} > ${a.fullName}`;
        tests[name] = {
          status: a.status,
          messages: messagesOf(dir, a.failureMessages),
        };
        const meta = a.meta as { alibi?: { cached?: boolean } } | undefined;
        if (meta?.alibi?.cached === true) cached.add(name);
      }
    }
  }
  return { code, tests, cached, out };
}

export const KINDS = [
  'body',
  'init',
  'key',
  'kind',
  'within',
  'away',
  'delete',
  'types',
  'beside',
] as const;

export type Kind = (typeof KINDS)[number];

export const REACHES = [
  'direct',
  'second',
  'reexport',
  'default',
  'namespace',
] as const;

export type Reach = (typeof REACHES)[number];

/** A way a test's result can depend on a piece of project code, and the edits that change that piece. */
export type Way = {
  name: string;
  /** `lib.ts`, which exports `probe`; the test expects `await probe()` to equal `want`. */
  lib: string;
  files?: Files;
  want: string;
  edits: Partial<Record<Exclude<Kind, 'beside'>, readonly Change[]>>;
  wholeFile?: true;
  /** The test fails on the tree as written: its error message comes from the piece. */
  fails?: true;
};

const TAIL =
  "export function other() { return 'other'; }\nexport function spare() { return 's1'; }\n";

const BESIDE: Change = ['lib.ts', "return 's1';", "return 's2';"];

export const changesOf = (w: Way, kind: Kind): readonly Change[] | undefined =>
  kind === 'beside' ? [BESIDE] : w.edits[kind];

const IMPORT: Record<Reach, string> = {
  direct: "import { probe, other } from './lib';\nconst m = { probe, other };",
  second: "import { probe, other } from './mid';\nconst m = { probe, other };",
  reexport:
    "import { probe, other } from './mid';\nconst m = { probe, other };",
  default: "import m from './mid';",
  namespace: "import * as m from './lib';",
};

const MID: Partial<Record<Reach, string>> = {
  second:
    "import { probe as p, other as o } from './lib';\nexport function probe() { return p(); }\nexport function other() { return o(); }\n",
  reexport: "export { probe, other } from './lib';\n",
  default:
    "import { probe, other } from './lib';\nexport default { probe, other };\n",
};

export const folderOf = (w: Way, r: Reach) => `${w.name}.${r}`;

export function entryFiles(w: Way, r: Reach): Files {
  const at = folderOf(w, r);
  const files: Files = {
    [`${at}/lib.ts`]: `${w.lib}${TAIL}`,
    [`${at}/x.spec.ts`]: [
      "import { expect, it } from 'vitest';",
      IMPORT[r],
      `it('dep', async () => { expect(await m.probe()).toEqual(${w.want}); });`,
      "it('other', () => { expect(m.other()).toBe('other'); });",
      "it('plain', () => { expect(1).toBe(1); });",
      '',
    ].join('\n'),
  };
  if (MID[r] !== undefined) files[`${at}/mid.ts`] = MID[r];
  for (const [p, t] of Object.entries(w.files ?? {})) files[`${at}/${p}`] = t;
  return files;
}

export type Checked = {
  entry: string;
  kind: Kind;
  /** Tests whose report after the edit, or again after it, is not the full run's. */
  diffs: string[];
  /** Tests reported from the store after the edit. */
  reused: string[];
  /** Tests run after the edit. */
  ran: string[];
  /** Tests of the first run that did not pass: the entry itself is wrong. */
  broken: string[];
  /** Tests not reported from the store when nothing changed after the edit, but those whose last run threw. */
  rerun: string[];
};

const TESTS = ['dep', 'other', 'plain'];

/** A failure that is not an assertion's: the tool never reports such a result again. */
const threw = (t: Test) =>
  t.status === 'failed' &&
  !t.messages.every((m) => m.startsWith('AssertionError'));

const shown = (t: Test | undefined) =>
  t === undefined ? 'absent' : [t.status, ...t.messages].join(' :: ');

/** First run on an empty store, the edits, a run with the tool, a full run without it, a run with nothing changed. */
export async function check(
  name: string,
  kind: Kind,
  entries: readonly (readonly [Way, Reach])[],
): Promise<{ checked: Checked[]; dir: string; codes: Out['code'][] }> {
  const files: Files = {};
  for (const [w, r] of entries) Object.assign(files, entryFiles(w, r));
  const dir = project(name, files);
  const wholeFile = entries.flatMap(([w, r]) =>
    w.wholeFile === true ? [`${folderOf(w, r)}/x.spec.ts`] : [],
  );
  const first = await go(dir, { plugin: true, wholeFile });
  for (const [w, r] of entries)
    for (const [p, from, to] of changesOf(w, kind) ?? [])
      apply(dir, [
        `${folderOf(w, r)}/${p}`,
        from,
        from === '' && p === 'lib.ts' ? `${to}${TAIL}` : to,
      ]);
  const said =
    process.env['ALIBI_CORPUS_WHY'] === '1' ? await why(dir, wholeFile) : [];
  const edited = await go(dir, { plugin: true, wholeFile });
  const full = await go(dir, { plugin: false });
  const before =
    process.env['ALIBI_CORPUS_WHY'] === '1' ? await why(dir, wholeFile) : [];
  const again = await go(dir, { plugin: true, wholeFile });
  const checked = entries.map(([w, r]): Checked => {
    const names = [
      ...TESTS.map((t) => `${folderOf(w, r)}/x.spec.ts > ${t}`),
      `${folderOf(w, r)}/x.spec.ts (file)`,
    ];
    const diffs: string[] = [];
    for (const t of names) {
      const want = shown(full.tests[t]);
      if (shown(edited.tests[t]) !== want)
        diffs.push(
          `${t}: after the edit ${shown(edited.tests[t])}; full run ${want}`,
        );
      if (shown(again.tests[t]) !== want)
        diffs.push(`${t}: again ${shown(again.tests[t])}; full run ${want}`);
    }
    return {
      entry: folderOf(w, r),
      kind,
      diffs,
      reused: names.filter((t) => edited.cached.has(t)),
      ran: names.filter(
        (t) =>
          !t.endsWith('(file)') &&
          edited.tests[t] !== undefined &&
          !edited.cached.has(t),
      ),
      broken: names.filter(
        (t) =>
          first.tests[t] !== undefined &&
          first.tests[t].status !==
            (w.fails === true && t.endsWith('> dep') ? 'failed' : 'passed'),
      ),
      rerun: names.filter(
        (t) =>
          !t.endsWith('(file)') &&
          again.tests[t] !== undefined &&
          !again.cached.has(t) &&
          !threw(again.tests[t]),
      ),
    };
  });
  writeFileSync(
    `${dir}.summary.json`,
    JSON.stringify(
      {
        name,
        kind,
        codes: [first.code, edited.code, full.code, again.code],
        why: [...said, '-- before again', ...before],
        said: [first, edited, again].map((o) =>
          o.out.split('\n').filter((l) => l.includes('alibi')),
        ),
        checked,
      },
      null,
      1,
    ),
  );
  return { checked, dir, codes: [edited.code, full.code, again.code] };
}

const L = (...lines: string[]) => `${lines.join('\n')}\n`;

const PROTOTYPES: Way[] = [
  {
    name: 'proto-assign',
    lib: L(
      'class C { m() { return 1; } }',
      'C.prototype.m = function () { return 2; };',
      'export function probe() { return new C().m(); }',
    ),
    want: '2',
    edits: {
      body: [['lib.ts', 'return 2;', 'return 3;']],
      key: [['lib.ts', 'C.prototype.m =', '(C.prototype as any).n =']],
      kind: [
        [
          'lib.ts',
          'C.prototype.m = function () { return 2; };',
          "Object.defineProperty(C.prototype, 'm', { get() { return () => 2; } });",
        ],
      ],
      within: [
        [
          'lib.ts',
          '',
          L(
            'export function probe() { return new C().m(); }',
            'class C { m() { return 1; } }',
            'C.prototype.m = function () { return 2; };',
          ),
        ],
      ],
      delete: [['lib.ts', 'C.prototype.m = function () { return 2; };', '']],
    },
  },
  {
    name: 'set-proto',
    lib: L(
      "const base = { hi() { return 'base'; } };",
      'const o = { own: 1 };',
      'Object.setPrototypeOf(o, base);',
      'export function probe() { return (o as any).hi(); }',
    ),
    want: "'base'",
    edits: {
      body: [['lib.ts', "return 'base';", "return 'BASE';"]],
      key: [['lib.ts', 'hi() {', 'ho() {']],
      kind: [
        [
          'lib.ts',
          "hi() { return 'base'; }",
          "get hi() { return () => 'base'; }",
        ],
      ],
      within: [
        [
          'lib.ts',
          "const base = { hi() { return 'base'; } };\nconst o = { own: 1 };",
          "const o = { own: 1 };\nconst base = { hi() { return 'base'; } };",
        ],
      ],
      away: [
        ['base.ts', '', "export const base = { hi() { return 'base'; } };\n"],
        [
          'lib.ts',
          "const base = { hi() { return 'base'; } };",
          "import { base } from './base';",
        ],
      ],
      delete: [['lib.ts', 'Object.setPrototypeOf(o, base);', '']],
    },
  },
  {
    name: 'proto-other-module',
    lib: L(
      "import { C } from './c';",
      "import './add';",
      'export function probe() { return (new C() as any).extra(); }',
    ),
    files: {
      'c.ts': 'export class C { v = 4; }\n',
      'add.ts': L(
        "import { C } from './c';",
        '(C.prototype as any).extra = function (this: any) { return this.v * 2; };',
      ),
    },
    want: '8',
    edits: {
      body: [['add.ts', 'this.v * 2', 'this.v * 3']],
      init: [['c.ts', 'v = 4', 'v = 5']],
      key: [['add.ts', '.extra =', '.other =']],
      kind: [
        [
          'add.ts',
          '(C.prototype as any).extra = function (this: any) { return this.v * 2; };',
          "Object.defineProperty(C.prototype, 'extra', { value: function (this: any) { return this.v * 2; } });",
        ],
      ],
      within: [
        [
          'lib.ts',
          "import { C } from './c';\nimport './add';",
          "import './add';\nimport { C } from './c';",
        ],
      ],
      delete: [['add.ts', '', "import { C } from './c';\nvoid C;\n"]],
    },
  },
  {
    name: 'define-on-proto',
    lib: L(
      'class C {}',
      "Object.defineProperty(C.prototype, 'x', { get() { return 'got'; }, configurable: true });",
      'export function probe() { return (new C() as any).x; }',
    ),
    want: "'got'",
    edits: {
      body: [['lib.ts', "return 'got';", "return 'GOT';"]],
      key: [['lib.ts', "C.prototype, 'x'", "C.prototype, 'y'"]],
      kind: [['lib.ts', "get() { return 'got'; }", "value: 'got'"]],
      within: [
        [
          'lib.ts',
          'class C {}\n',
          'export function first() { return 0; }\nclass C {}\n',
        ],
      ],
      delete: [
        [
          'lib.ts',
          "Object.defineProperty(C.prototype, 'x', { get() { return 'got'; }, configurable: true });",
          '',
        ],
      ],
    },
  },
  {
    name: 'mixin',
    lib: L(
      "const Greets = (B: any) => class extends B { greet() { return 'hi ' + this.name; } };",
      "class Base { name = 'ann'; }",
      'const Mixed = Greets(Base);',
      'export function probe() { return new Mixed().greet(); }',
    ),
    want: "'hi ann'",
    edits: {
      body: [['lib.ts', "'hi ' + this.name", "'yo ' + this.name"]],
      init: [['lib.ts', "name = 'ann'", "name = 'bob'"]],
      key: [['lib.ts', 'greet() {', 'great() {']],
      away: [
        [
          'mixin.ts',
          '',
          "export const Greets = (B: any) => class extends B { greet() { return 'hi ' + this.name; } };\n",
        ],
        [
          'lib.ts',
          "const Greets = (B: any) => class extends B { greet() { return 'hi ' + this.name; } };",
          "import { Greets } from './mixin';",
        ],
      ],
      delete: [
        [
          'lib.ts',
          'const Mixed = Greets(Base);',
          'const Mixed: any = Base; void Greets;',
        ],
      ],
    },
  },
];

const SYMBOLS: Way[] = [
  {
    name: 'symbol-key',
    lib: L(
      "const K = Symbol('k');",
      "const o = { [K]() { return 'sym'; } };",
      'export function probe() { return o[K](); }',
    ),
    want: "'sym'",
    edits: {
      body: [['lib.ts', "return 'sym';", "return 'SYM';"]],
      init: [['lib.ts', "Symbol('k')", "Symbol('j')"]],
      key: [['lib.ts', '{ [K]() {', "{ [Symbol('k')]() {"]],
      kind: [
        [
          'lib.ts',
          "[K]() { return 'sym'; }",
          "get [K]() { return () => 'sym'; }",
        ],
      ],
    },
  },
  {
    name: 'computed-const',
    lib: L(
      "const NAME = 'go';",
      'const o = { [NAME]() { return 1; } };',
      'export function probe() { return (o as any).go(); }',
    ),
    want: '1',
    edits: {
      body: [['lib.ts', 'return 1;', 'return 2;']],
      init: [['lib.ts', "const NAME = 'go';", "const NAME = 'run';"]],
      within: [
        [
          'lib.ts',
          "const NAME = 'go';\n",
          "export const before = 0;\nconst NAME = 'go';\n",
        ],
      ],
    },
  },
  {
    name: 'computed-imported',
    lib: L(
      "import { NAME } from './keys';",
      'const o = { [NAME]() { return 1; } };',
      'export function probe() { return (o as any).go(); }',
    ),
    files: { 'keys.ts': "export const NAME = 'go';\n" },
    want: '1',
    edits: {
      body: [['lib.ts', 'return 1;', 'return 2;']],
      init: [['keys.ts', "'go'", "'run'"]],
      away: [
        ['names.ts', '', "export const NAME = 'go';\n"],
        ['keys.ts', '', "export { NAME } from './names';\n"],
      ],
      delete: [['keys.ts', '', "export const NAME = 'gone';\n"]],
    },
  },
  {
    name: 'computed-expr',
    lib: L(
      "const o = { ['g' + 'o']() { return 1; } };",
      'export function probe() { return (o as any).go(); }',
    ),
    want: '1',
    edits: {
      body: [['lib.ts', 'return 1;', 'return 2;']],
      key: [['lib.ts', "'g' + 'o'", "'g' + 'a'"]],
    },
  },
  {
    name: 'well-known-iterator',
    lib: L(
      'class R { *[Symbol.iterator]() { yield 1; yield 2; } }',
      'export function probe() { return [...new R()]; }',
    ),
    want: '[1, 2]',
    edits: {
      body: [['lib.ts', 'yield 2;', 'yield 3;']],
      key: [['lib.ts', '*[Symbol.iterator]', '*[Symbol.asyncIterator]']],
      kind: [
        [
          'lib.ts',
          '*[Symbol.iterator]() { yield 1; yield 2; }',
          '[Symbol.iterator]() { return [1, 2][Symbol.iterator](); }',
        ],
      ],
    },
  },
  {
    name: 'well-known-async-iterator',
    lib: L(
      "const src = { async *[Symbol.asyncIterator]() { yield 'a'; yield 'b'; } };",
      'export async function probe() { const out: string[] = []; for await (const x of src) out.push(x); return out; }',
    ),
    want: "['a', 'b']",
    edits: {
      body: [['lib.ts', "yield 'b';", "yield 'c';"]],
      key: [
        [
          'lib.ts',
          'async *[Symbol.asyncIterator]',
          'async *[Symbol.toStringTag]',
        ],
      ],
    },
  },
  {
    name: 'well-known-to-primitive',
    lib: L(
      "class M { [Symbol.toPrimitive](hint: string) { return hint === 'number' ? 42 : 'm'; } }",
      "export function probe() { const m: any = new M(); return [+m, `${m}`, m + '']; }",
    ),
    want: "[42, 'm', 'm']",
    edits: {
      body: [['lib.ts', '? 42 :', '? 43 :']],
      key: [['lib.ts', '[Symbol.toPrimitive]', '[Symbol.toStringTag]']],
      kind: [
        [
          'lib.ts',
          "[Symbol.toPrimitive](hint: string) { return hint === 'number' ? 42 : 'm'; }",
          'valueOf() { return 42; }',
        ],
      ],
    },
  },
  {
    name: 'well-known-has-instance',
    lib: L(
      'class Even { static [Symbol.hasInstance](n: number) { return n % 2 === 0; } }',
      'export function probe() { return [(2 as any) instanceof Even, (3 as any) instanceof Even]; }',
    ),
    want: '[true, false]',
    edits: {
      body: [['lib.ts', '=== 0;', '=== 1;']],
      delete: [
        [
          'lib.ts',
          'static [Symbol.hasInstance](n: number) { return n % 2 === 0; }',
          '',
        ],
      ],
    },
  },
  {
    name: 'well-known-to-string-tag',
    lib: L(
      "class T { get [Symbol.toStringTag]() { return 'Tee'; } }",
      'export function probe() { return Object.prototype.toString.call(new T()); }',
    ),
    want: "'[object Tee]'",
    edits: {
      body: [['lib.ts', "return 'Tee';", "return 'Two';"]],
      kind: [
        [
          'lib.ts',
          "get [Symbol.toStringTag]() { return 'Tee'; }",
          "[Symbol.toStringTag] = 'Tee';",
        ],
      ],
    },
  },
  {
    name: 'well-known-species',
    lib: L(
      'class Li extends Array { static get [Symbol.species]() { return Array; } }',
      'export function probe() { const l = Li.from([1, 2]); const m = l.map((x) => x); return [l instanceof Li, m instanceof Li]; }',
    ),
    want: '[true, false]',
    edits: {
      body: [['lib.ts', 'return Array; }', 'return Li; }']],
      delete: [
        ['lib.ts', ' static get [Symbol.species]() { return Array; } ', ' '],
      ],
    },
  },
  {
    name: 'well-known-dispose',
    lib: L(
      "class Res { static log: string[] = []; [Symbol.dispose]() { Res.log.push('closed'); } }",
      'export function probe() { { using r = new Res(); void r; } return Res.log; }',
    ),
    want: "['closed']",
    edits: {
      body: [['lib.ts', "push('closed')", "push('shut')"]],
      key: [['lib.ts', '[Symbol.dispose]()', '[Symbol.asyncDispose]()']],
    },
  },
];

const ACCESSORS: Way[] = [
  {
    name: 'getter',
    lib: L(
      "class C { get v() { return 'g'; } }",
      'export function probe() { return new C().v; }',
    ),
    want: "'g'",
    edits: {
      body: [['lib.ts', "return 'g';", "return 'h';"]],
      key: [['lib.ts', 'get v()', 'get w()']],
      kind: [['lib.ts', "get v() { return 'g'; }", "v = 'g';"]],
      delete: [['lib.ts', "get v() { return 'g'; }", '']],
    },
  },
  {
    name: 'getter-same-result',
    lib: L(
      "class C { get v() { return 'g'; } }",
      'export function probe() { return new C().v; }',
    ),
    want: "'g'",
    edits: { body: [['lib.ts', "return 'g';", "return 'g' + '';"]] },
  },
  {
    name: 'setter',
    lib: L(
      'class C { _v = 0; set v(x: number) { this._v = x * 2; } }',
      'export function probe() { const c = new C(); c.v = 5; return c._v; }',
    ),
    want: '10',
    edits: {
      body: [['lib.ts', 'x * 2', 'x * 3']],
      init: [['lib.ts', '_v = 0;', '_v = 1;']],
      kind: [['lib.ts', 'set v(x: number)', 'v(x: number)']],
    },
  },
  {
    name: 'static-accessor',
    lib: L(
      'class C { static #n = 3; static get n() { return C.#n; } }',
      'export function probe() { return C.n; }',
    ),
    want: '3',
    edits: {
      init: [['lib.ts', '#n = 3', '#n = 4']],
      body: [['lib.ts', 'return C.#n;', 'return C.#n + 1;']],
      kind: [['lib.ts', 'static get n()', 'get n()']],
    },
  },
  {
    name: 'literal-accessor',
    lib: L(
      'const o = { base: 2, get twice() { return this.base * 2; } };',
      'export function probe() { return o.twice; }',
    ),
    want: '4',
    edits: {
      init: [['lib.ts', 'base: 2', 'base: 3']],
      body: [['lib.ts', 'this.base * 2', 'this.base * 3']],
      within: [
        [
          'lib.ts',
          'base: 2, get twice() { return this.base * 2; }',
          'get twice() { return this.base * 2; }, base: 2',
        ],
      ],
      away: [
        [
          'o.ts',
          '',
          'export const o = { base: 2, get twice() { return this.base * 2; } };\n',
        ],
        [
          'lib.ts',
          'const o = { base: 2, get twice() { return this.base * 2; } };',
          "import { o } from './o';",
        ],
      ],
    },
  },
  {
    name: 'lazy-getter',
    lib: L(
      'let calls = 0;',
      "function compute() { calls++; return 'lazy'; }",
      "const o = { get v(): string { const val = compute(); Object.defineProperty(this, 'v', { value: val }); return val; } };",
      'export function probe() { return [o.v, o.v, calls]; }',
    ),
    want: "['lazy', 'lazy', 1]",
    edits: {
      body: [['lib.ts', "return 'lazy';", "return 'LAZY';"]],
      kind: [
        ['lib.ts', "Object.defineProperty(this, 'v', { value: val }); ", ''],
      ],
    },
  },
];

const TRAPS: readonly (readonly [
  trap: string,
  handler: string,
  use: string,
  want: string,
  other: string,
])[] = [
  [
    'get',
    "get: (_t: any, k: any) => 'k:' + String(k)",
    'p.foo',
    "'k:foo'",
    "'K:' + String(k)",
  ],
  [
    'set',
    'set: (t: any, k: any, v: any) => { t[k] = v * 10; return true; }',
    '(p.a = 2, t.a)',
    '20',
    'v * 100',
  ],
  [
    'has',
    "has: (_t: any, k: any) => k === 'magic'",
    "['magic' in p, 'x' in p]",
    '[true, false]',
    "k === 'x'",
  ],
  [
    'deleteProperty',
    'deleteProperty: (t: any, k: any) => { t.gone = k; return true; }',
    '(delete p.z, t.gone)',
    "'z'",
    "'k'",
  ],
  [
    'ownKeys',
    "ownKeys: () => ['b', 'a']",
    'Reflect.ownKeys(p)',
    "['b', 'a']",
    "['a', 'b']",
  ],
  [
    'getOwnPropertyDescriptor',
    'getOwnPropertyDescriptor: () => ({ value: 7, configurable: true, enumerable: true, writable: true })',
    'Object.getOwnPropertyDescriptor(p, "q")!.value',
    '7',
    '({ value: 8, configurable: true, enumerable: true, writable: true })',
  ],
  [
    'defineProperty',
    'defineProperty: (t: any, k: any) => { t.defined = k; return true; }',
    '(Object.defineProperty(p, "d", { value: 1, configurable: true }), t.defined)',
    "'d'",
    "'D'",
  ],
  [
    'getPrototypeOf',
    'getPrototypeOf: () => Array.prototype',
    'p instanceof Array',
    'true',
    'Object.prototype',
  ],
  [
    'setPrototypeOf',
    'setPrototypeOf: (t: any) => { t.setTo = true; return true; }',
    '(Object.setPrototypeOf(p, null), t.setTo)',
    'true',
    'false',
  ],
  [
    'isExtensible',
    'isExtensible: (t: any) => { t.asked = 1; return Reflect.isExtensible(t); }',
    '(Object.isExtensible(p), t.asked)',
    '1',
    '2',
  ],
  [
    'preventExtensions',
    'preventExtensions: (t: any) => { t.stopped = 1; return false; }',
    '(Reflect.preventExtensions(p), t.stopped)',
    '1',
    '2',
  ],
  [
    'apply',
    'apply: (_t: any, _this: any, a: any[]) => a.length * 3',
    'p(1, 2)',
    '6',
    'a.length * 4',
  ],
  [
    'construct',
    'construct: (_t: any, a: any[]) => ({ made: a[0] })',
    'new p(9).made',
    '9',
    '({ made: a[0] + 1 })',
  ],
];

const flip = (trap: string, handler: string, other: string) => {
  const parts: Record<string, readonly [string, string]> = {
    get: ["'k:' + String(k)", other],
    set: ['v * 10', other],
    has: ["k === 'magic'", other],
    deleteProperty: ['t.gone = k', `t.gone = ${other}`],
    ownKeys: ["['b', 'a']", other],
    getOwnPropertyDescriptor: [
      '({ value: 7, configurable: true, enumerable: true, writable: true })',
      other,
    ],
    defineProperty: ['t.defined = k', `t.defined = ${other}`],
    getPrototypeOf: ['Array.prototype', other],
    setPrototypeOf: ['t.setTo = true', `t.setTo = ${other}`],
    isExtensible: ['t.asked = 1', `t.asked = ${other}`],
    preventExtensions: ['t.stopped = 1', `t.stopped = ${other}`],
    apply: ['a.length * 3', other],
    construct: ['({ made: a[0] })', other],
  };
  const [from, to] = parts[trap]!;
  if (!handler.includes(from))
    throw new Error(`the ${trap} handler holds no ${from}`);
  return [from, to] as const;
};

const PROXIES: Way[] = [
  ...TRAPS.map(([trap, handler, use, want, other]): Way => {
    const [from, to] = flip(trap, handler, other);
    const target =
      trap === 'apply' || trap === 'construct' ? 'function () {}' : '{}';
    return {
      name: `proxy-${trap}`,
      lib: L(
        `const t: any = ${target};`,
        `const p: any = new Proxy(t, { ${handler} });`,
        `export function probe() { return ${use}; }`,
      ),
      want,
      edits: {
        body: [['lib.ts', from, to]],
        key: [['lib.ts', `{ ${trap}:`, `{ ${trap}Not:`]],
      },
    };
  }),
  {
    name: 'reflect',
    lib: L(
      'const target = { a: 1, get b() { return this.a + 1; } };',
      "export function probe() { return Reflect.get(target, 'b', { a: 10 }); }",
    ),
    want: '11',
    edits: {
      body: [['lib.ts', 'this.a + 1', 'this.a + 2']],
      kind: [['lib.ts', 'get b() { return this.a + 1; }', 'b: 2']],
    },
  },
  {
    name: 'revocable',
    lib: L(
      'const { proxy, revoke } = Proxy.revocable({ v: 1 } as any, {});',
      'revoke();',
      'export function probe() { try { return proxy.v; } catch (e) { return (e as Error).constructor.name; } }',
    ),
    want: "'TypeError'",
    edits: {
      delete: [['lib.ts', 'revoke();', '']],
      within: [
        ['lib.ts', 'revoke();\n', 'export const before = 0;\nrevoke();\n'],
      ],
    },
  },
  {
    name: 'proxy-prototype',
    lib: L(
      "const proto = new Proxy({}, { get: (_t, k) => (k === 'hello' ? () => 'from proxy' : undefined) });",
      'const o = Object.create(proto);',
      'export function probe() { return o.hello(); }',
    ),
    want: "'from proxy'",
    edits: {
      body: [['lib.ts', "() => 'from proxy'", "() => 'From proxy'"]],
      key: [['lib.ts', "k === 'hello'", "k === 'help'"]],
      delete: [
        [
          'lib.ts',
          'const o = Object.create(proto);',
          'const o = Object.create({}); void proto;',
        ],
      ],
    },
  },
];

const CONVERSIONS: Way[] = [
  {
    name: 'to-string-template',
    lib: L(
      "class P { toString() { return 'pt'; } }",
      'export function probe() { return `<${new P()}>`; }',
    ),
    want: "'<pt>'",
    edits: {
      body: [['lib.ts', "return 'pt';", "return 'PT';"]],
      key: [['lib.ts', 'toString()', 'toStrin()']],
      kind: [
        ['lib.ts', "toString() { return 'pt'; }", "toString = () => 'pt';"],
      ],
    },
  },
  {
    name: 'value-of-plus',
    lib: L(
      'const money = { valueOf() { return 5; } };',
      'export function probe() { return (money as any) + 1; }',
    ),
    want: '6',
    edits: {
      body: [['lib.ts', 'return 5;', 'return 6;']],
      key: [['lib.ts', 'valueOf()', 'valueof()']],
      away: [
        ['money.ts', '', 'export const money = { valueOf() { return 5; } };\n'],
        [
          'lib.ts',
          'const money = { valueOf() { return 5; } };',
          "import { money } from './money';",
        ],
      ],
    },
  },
  {
    name: 'to-json',
    lib: L(
      "class D { toJSON() { return { kind: 'd' }; } }",
      'export function probe() { return JSON.stringify({ d: new D() }); }',
    ),
    want: '\'{"d":{"kind":"d"}}\'',
    edits: {
      body: [['lib.ts', "kind: 'd'", "kind: 'e'"]],
      key: [['lib.ts', 'toJSON()', 'toJson()']],
      kind: [
        [
          'lib.ts',
          "toJSON() { return { kind: 'd' }; }",
          "get toJSON() { return () => ({ kind: 'd' }); }",
        ],
      ],
    },
  },
  {
    name: 'value-of-compare',
    lib: L(
      'class V { constructor(public n: number) {} valueOf() { return this.n; } }',
      'export function probe() { return (new V(2) as any) < (new V(3) as any); }',
    ),
    want: 'true',
    edits: {
      body: [['lib.ts', 'return this.n;', 'return -this.n;']],
      delete: [['lib.ts', ' valueOf() { return this.n; }', '']],
    },
  },
  {
    name: 'string-call',
    lib: L(
      "const o = { toString() { return 'str'; } };",
      'export function probe() { return String(o); }',
    ),
    want: "'str'",
    edits: {
      body: [['lib.ts', "return 'str';", "return 'STR';"]],
      delete: [['lib.ts', "{ toString() { return 'str'; } }", '{}']],
    },
  },
];

const TEMPLATES: Way[] = [
  {
    name: 'tag-function',
    lib: L(
      "function tag(s: TemplateStringsArray, ...v: unknown[]) { return s.join('|') + v.length; }",
      'export function probe() { return tag`a${1}b${2}c`; }',
    ),
    want: "'a|b|c2'",
    edits: {
      body: [['lib.ts', "s.join('|')", "s.join('/')"]],
      away: [
        [
          'tag.ts',
          '',
          "export function tag(s: TemplateStringsArray, ...v: unknown[]) { return s.join('|') + v.length; }\n",
        ],
        [
          'lib.ts',
          "function tag(s: TemplateStringsArray, ...v: unknown[]) { return s.join('|') + v.length; }",
          "import { tag } from './tag';",
        ],
      ],
    },
  },
  {
    name: 'tag-raw',
    lib: L(
      'const lengths = (s: TemplateStringsArray) => [s[0]!.length, s.raw[0]!.length];',
      'export function probe() { return lengths`x\\ty`; }',
    ),
    want: '[3, 4]',
    edits: {
      body: [
        [
          'lib.ts',
          '[s[0]!.length, s.raw[0]!.length]',
          '[s.raw[0]!.length, s[0]!.length]',
        ],
      ],
      init: [['lib.ts', 'lengths`x\\ty`', 'lengths`x\\t\\ty`']],
    },
  },
  {
    name: 'tag-cached-strings',
    lib: L(
      'const seen = new Set<TemplateStringsArray>();',
      'function tag(s: TemplateStringsArray) { seen.add(s); return seen.size; }',
      'const f = () => tag`same`;',
      'export function probe() { f(); f(); return seen.size; }',
    ),
    want: '1',
    edits: {
      kind: [
        [
          'lib.ts',
          'const f = () => tag`same`;',
          "const f = () => tag(Object.assign(['same'], { raw: ['same'] }) as any);",
        ],
      ],
      body: [
        [
          'lib.ts',
          'seen.add(s); return seen.size;',
          'seen.add(s); seen.add([] as any); return seen.size;',
        ],
      ],
    },
  },
];

const GENERATORS: Way[] = [
  {
    name: 'generator',
    lib: L(
      'function* nums() { yield 1; yield 2; }',
      'export function probe() { return [...nums()]; }',
    ),
    want: '[1, 2]',
    edits: {
      body: [['lib.ts', 'yield 2;', 'yield 3;']],
      kind: [
        [
          'lib.ts',
          'function* nums() { yield 1; yield 2; }',
          'function nums() { return [1, 2]; }',
        ],
      ],
      away: [
        ['nums.ts', '', 'export function* nums() { yield 1; yield 2; }\n'],
        [
          'lib.ts',
          'function* nums() { yield 1; yield 2; }',
          "import { nums } from './nums';",
        ],
      ],
    },
  },
  {
    name: 'async-generator',
    lib: L(
      "async function* tick() { yield 'a'; await null; yield 'b'; }",
      'export async function probe() { const r: string[] = []; for await (const x of tick()) r.push(x); return r; }',
    ),
    want: "['a', 'b']",
    edits: {
      body: [['lib.ts', "yield 'b';", "yield 'c';"]],
      kind: [
        [
          'lib.ts',
          "async function* tick() { yield 'a'; await null; yield 'b'; }",
          "function* tick() { yield 'a'; yield 'b'; }",
        ],
      ],
    },
  },
  {
    name: 'yield-star',
    lib: L(
      "function* inner() { yield 'i1'; yield 'i2'; }",
      "function* outer() { yield 'o'; yield* inner(); }",
      'export function probe() { return [...outer()]; }',
    ),
    want: "['o', 'i1', 'i2']",
    edits: {
      body: [['lib.ts', "yield 'i2';", "yield 'i3';"]],
      delete: [['lib.ts', ' yield* inner();', ' void inner;']],
      within: [
        [
          'lib.ts',
          "function* inner() { yield 'i1'; yield 'i2'; }\nfunction* outer() { yield 'o'; yield* inner(); }",
          "function* outer() { yield 'o'; yield* inner(); }\nfunction* inner() { yield 'i1'; yield 'i2'; }",
        ],
      ],
    },
  },
  {
    name: 'closed-early',
    lib: L(
      'let closed = false;',
      'function* g() { try { yield 1; yield 2; } finally { closed = true; } }',
      'export function probe() { for (const x of g()) { if (x === 1) break; } return closed; }',
    ),
    want: 'true',
    edits: {
      body: [
        [
          'lib.ts',
          'finally { closed = true; }',
          'finally { closed = !closed; closed = false; }',
        ],
      ],
      init: [
        [
          'lib.ts',
          'let closed = false;',
          'let closed = 0 as unknown as boolean;',
        ],
      ],
      kind: [['lib.ts', 'if (x === 1) break;', 'void x;']],
    },
  },
  {
    name: 'for-await-sync',
    lib: L(
      'const ps = () => [Promise.resolve(1), Promise.resolve(2)];',
      'export async function probe() { let s = 0; for await (const x of ps()) s += x; return s; }',
    ),
    want: '3',
    edits: {
      body: [['lib.ts', 'Promise.resolve(2)', 'Promise.resolve(3)']],
    },
  },
];

const BUILTINS: Way[] = [
  {
    name: 'builtin-added',
    lib: L(
      'declare global { interface Array<T> { total(): number } }',
      "Object.defineProperty(Array.prototype, 'total', { value: function (this: number[]) { return this.reduce((a, b) => a + b, 0); }, configurable: true });",
      'export function probe() { return [1, 2, 3].total(); }',
    ),
    want: '6',
    edits: {
      body: [['lib.ts', 'a + b, 0)', 'a + b, 1)']],
      key: [['lib.ts', "Array.prototype, 'total'", "Array.prototype, 'sum'"]],
      types: [['lib.ts', 'total(): number', 'total(): number; sum?(): number']],
    },
  },
  {
    name: 'builtin-replaced',
    wholeFile: true,
    lib: L(
      'const includes = Array.prototype.includes;',
      "Array.prototype.includes = function (this: unknown[], x: unknown) { return x === 'magic' || includes.call(this, x); };",
      "export function probe() { return [([] as unknown[]).includes('magic'), [1].includes(1)]; }",
    ),
    want: '[true, true]',
    edits: {
      body: [['lib.ts', "x === 'magic'", "x === 'magik'"]],
      delete: [
        [
          'lib.ts',
          "Array.prototype.includes = function (this: unknown[], x: unknown) { return x === 'magic' || includes.call(this, x); };",
          'void includes;',
        ],
      ],
    },
  },
  {
    name: 'extends-array',
    lib: L(
      'class Stack<T> extends Array<T> { peek() { return this[this.length - 1]; } }',
      'export function probe() { const s = new Stack<number>(); s.push(1, 2); return [s.peek(), s.length, Array.isArray(s)]; }',
    ),
    want: '[2, 2, true]',
    edits: {
      body: [['lib.ts', 'this[this.length - 1]', 'this[0]']],
      kind: [
        [
          'lib.ts',
          'peek() { return this[this.length - 1]; }',
          'get peek() { return () => this[this.length - 1]; }',
        ],
      ],
    },
  },
  {
    name: 'extends-error',
    lib: L(
      "class NotFound extends Error { name = 'NotFound'; constructor(what: string) { super(`no ${what}`); } }",
      "export function probe() { throw new NotFound('x'); }",
    ),
    want: 'null',
    fails: true,
    edits: {
      body: [['lib.ts', 'super(`no ${what}`)', 'super(`none ${what}`)']],
      init: [['lib.ts', "name = 'NotFound'", "name = 'Missing'"]],
    },
  },
  {
    name: 'extends-promise',
    lib: L(
      "class Later<T> extends Promise<T> { tag = 'later'; }",
      'export async function probe() { const p = Later.resolve(3); const q = p.then((x) => x + 1); return [p instanceof Later, q instanceof Later, await q, (q as any).tag]; }',
    ),
    want: "[true, true, 4, 'later']",
    edits: {
      init: [['lib.ts', "tag = 'later'", "tag = 'soon'"]],
      kind: [['lib.ts', "tag = 'later';", "get tag() { return 'later'; }"]],
    },
  },
  {
    name: 'extends-map',
    lib: L(
      'class Counter extends Map<string, number> { add(k: string) { this.set(k, (this.get(k) ?? 0) + 1); return this; } }',
      "export function probe() { return [...new Counter().add('a').add('a').add('b')]; }",
    ),
    want: "[['a', 2], ['b', 1]]",
    edits: {
      body: [['lib.ts', '?? 0) + 1', '?? 0) + 2']],
    },
  },
];

const CLASSES: Way[] = [
  {
    name: 'field-initializer',
    lib: L(
      'class C { a = 1; b = this.a + 1; }',
      'export function probe() { return new C().b; }',
    ),
    want: '2',
    edits: {
      init: [['lib.ts', 'a = 1;', 'a = 5;']],
      within: [['lib.ts', 'a = 1; b = this.a + 1;', 'b = this.a + 1; a = 1;']],
      key: [['lib.ts', 'b = this.a + 1', 'c = this.a + 1']],
    },
  },
  {
    name: 'static-block',
    lib: L(
      "class C { static ready: string; static { C.ready = 'yes'; } }",
      'export function probe() { return C.ready; }',
    ),
    want: "'yes'",
    edits: {
      body: [['lib.ts', "C.ready = 'yes'", "C.ready = 'no'"]],
      delete: [['lib.ts', " static { C.ready = 'yes'; }", '']],
    },
  },
  {
    name: 'private-methods',
    lib: L(
      "class C { #secret() { return 's'; } static has(o: object) { return #secret in o; } reveal() { return this.#secret(); } }",
      'export function probe() { return [C.has(new C()), C.has({}), new C().reveal()]; }',
    ),
    want: "[true, false, 's']",
    edits: {
      body: [
        ['lib.ts', "#secret() { return 's'; }", "#secret() { return 't'; }"],
      ],
      kind: [['lib.ts', "#secret() { return 's'; }", "#secret = () => 's';"]],
    },
  },
  {
    name: 'super-in-literal',
    lib: L(
      "const base = { hi() { return 'base'; } };",
      "const child = { __proto__: base, hi() { return 'child>' + super.hi(); } };",
      'export function probe() { return child.hi(); }',
    ),
    want: "'child>base'",
    edits: {
      body: [['lib.ts', "return 'base';", "return 'BASE';"]],
      key: [['lib.ts', '__proto__: base,', 'proto: base,']],
    },
  },
  {
    name: 'class-expression-later',
    lib: L(
      'let K: any;',
      "K = class { v() { return 'late'; } };",
      'export function probe() { return new K().v(); }',
    ),
    want: "'late'",
    edits: {
      body: [['lib.ts', "return 'late';", "return 'early';"]],
      delete: [
        ['lib.ts', "K = class { v() { return 'late'; } };", 'K = class {};'],
      ],
    },
  },
  {
    name: 'decorator',
    lib: L(
      'function twice(_t: any, _k: string, d: PropertyDescriptor) { const f = d.value; d.value = function (this: any) { return f.call(this) * 2; }; }',
      'class C { @twice n() { return 3; } }',
      'export function probe() { return new C().n(); }',
    ),
    files: {
      'tsconfig.json':
        '{ "compilerOptions": { "experimentalDecorators": true } }\n',
    },
    want: '6',
    edits: {
      body: [['lib.ts', 'f.call(this) * 2', 'f.call(this) * 3']],
      delete: [['lib.ts', '@twice n()', 'n()']],
    },
  },
];

const FUNCTIONS: Way[] = [
  {
    name: 'closure-at-load',
    lib: L(
      'function counterFrom(start: number) { let n = start; return () => ++n; }',
      'const next = counterFrom(10);',
      'export function probe() { return next(); }',
    ),
    want: '11',
    edits: {
      body: [['lib.ts', '() => ++n', '() => (n += 2)']],
      init: [['lib.ts', 'counterFrom(10)', 'counterFrom(20)']],
      away: [
        [
          'counter.ts',
          '',
          'export function counterFrom(start: number) { let n = start; return () => ++n; }\n',
        ],
        [
          'lib.ts',
          'function counterFrom(start: number) { let n = start; return () => ++n; }',
          "import { counterFrom } from './counter';",
        ],
      ],
    },
  },
  {
    name: 'callback-sort',
    lib: L(
      'const byLen = (a: string, b: string) => a.length - b.length;',
      "export function probe() { return ['ccc', 'a', 'bb'].sort(byLen); }",
    ),
    want: "['a', 'bb', 'ccc']",
    edits: {
      body: [['lib.ts', 'a.length - b.length', 'b.length - a.length']],
      away: [
        [
          'by.ts',
          '',
          'export const byLen = (a: string, b: string) => a.length - b.length;\n',
        ],
        [
          'lib.ts',
          'const byLen = (a: string, b: string) => a.length - b.length;',
          "import { byLen } from './by';",
        ],
      ],
    },
  },
  {
    name: 'callback-replace',
    lib: L(
      'const up = (_m: string, c: string) => c.toUpperCase();',
      "export function probe() { return 'a-b'.replace(/-(\\w)/, up); }",
    ),
    want: "'aB'",
    edits: { body: [['lib.ts', 'c.toUpperCase()', 'c + c']] },
  },
  {
    name: 'callback-map-from',
    lib: L(
      'const sq = (x: number) => x * x;',
      'export function probe() { return [[1, 2].map(sq), Array.from({ length: 3 }, (_v, i) => sq(i))]; }',
    ),
    want: '[[1, 4], [0, 1, 4]]',
    edits: { body: [['lib.ts', 'x * x', 'x + x']] },
  },
  {
    name: 'callback-then',
    lib: L(
      'const inc = (x: number) => x + 1;',
      'export function probe() { return Promise.resolve(1).then(inc); }',
    ),
    want: '2',
    edits: { body: [['lib.ts', 'x + 1', 'x + 2']] },
  },
  {
    name: 'callback-microtask',
    lib: L(
      "const done = (res: (v: string) => void) => res('micro');",
      'export function probe() { return new Promise((res) => queueMicrotask(() => done(res))); }',
    ),
    want: "'micro'",
    edits: { body: [['lib.ts', "res('micro')", "res('macro')"]] },
  },
  {
    name: 'callback-timer',
    lib: L(
      "const fire = (res: (v: string) => void) => res('timer');",
      'export function probe() { return new Promise((res) => setTimeout(() => fire(res), 5)); }',
    ),
    want: "'timer'",
    edits: { body: [['lib.ts', "res('timer')", "res('clock')"]] },
  },
  {
    name: 'default-parameter',
    lib: L(
      "function greet(name = 'world') { return 'hello ' + name; }",
      'export function probe() { return greet(); }',
    ),
    want: "'hello world'",
    edits: {
      init: [['lib.ts', "name = 'world'", "name = 'there'"]],
      kind: [
        [
          'lib.ts',
          "function greet(name = 'world') { return 'hello ' + name; }",
          "const greet = (name = 'world') => 'hello ' + name;",
        ],
      ],
    },
  },
  {
    name: 'default-from-function',
    lib: L(
      "const fallback = () => 'dflt';",
      'function pick(v = fallback()) { return v; }',
      'export function probe() { return pick(); }',
    ),
    want: "'dflt'",
    edits: { body: [['lib.ts', "() => 'dflt'", "() => 'other'"]] },
  },
  {
    name: 'destructuring-defaults',
    lib: L(
      'const { a = 1, b = 2 } = { a: 5 } as { a?: number; b?: number };',
      'export function probe() { return a + b; }',
    ),
    want: '7',
    edits: {
      init: [['lib.ts', 'b = 2', 'b = 3']],
      key: [['lib.ts', '{ a: 5 }', '{ b: 5 }']],
    },
  },
  {
    name: 'optional-call',
    lib: L(
      "const maybe = (on: boolean) => (on ? { f: () => 'called' } : undefined);",
      'export function probe() { return [maybe(true)?.f(), maybe(false)?.f()]; }',
    ),
    want: "['called', undefined]",
    edits: { body: [['lib.ts', "() => 'called'", "() => 'rang'"]] },
  },
  {
    name: 'label-break',
    lib: L(
      'function search() { let found = -1; outer: for (let i = 0; i < 3; i++) { for (let j = 0; j < 3; j++) { if (i * j === 2) { found = i * 10 + j; break outer; } } } return found; }',
      'export function probe() { return search(); }',
    ),
    want: '12',
    edits: { kind: [['lib.ts', 'break outer;', 'break;']] },
  },
  {
    name: 'try-finally-return',
    lib: L(
      "function f() { try { return 'try'; } finally { return 'finally'; } }",
      'export function probe() { return f(); }',
    ),
    want: "'finally'",
    edits: {
      delete: [
        ['lib.ts', " finally { return 'finally'; }", ' finally { void 0; }'],
      ],
    },
  },
];

const TYPES: Way[] = [
  {
    name: 'enum',
    lib: L(
      "enum Color { Red = 'r', Green = 'g' }",
      'export function probe() { return Color.Green; }',
    ),
    want: "'g'",
    edits: {
      init: [['lib.ts', "Green = 'g'", "Green = 'G'"]],
      key: [['lib.ts', "Green = 'g'", "Blue = 'g'"]],
      within: [['lib.ts', "Red = 'r', Green = 'g'", "Green = 'g', Red = 'r'"]],
    },
  },
  {
    name: 'const-enum',
    lib: L(
      "import { Dir } from './dir';",
      'export function probe() { return Dir.Up + Dir.Down; }',
    ),
    files: { 'dir.ts': 'export const enum Dir { Up = 1, Down = 2 }\n' },
    want: '3',
    edits: {
      init: [['dir.ts', 'Down = 2', 'Down = 5']],
      kind: [['dir.ts', 'export const enum', 'export enum']],
    },
  },
  {
    name: 'namespace',
    lib: L(
      "namespace Geo { export const unit = 'km'; export function fmt(n: number) { return n + unit; } }",
      'export function probe() { return Geo.fmt(3); }',
    ),
    want: "'3km'",
    edits: {
      init: [['lib.ts', "unit = 'km'", "unit = 'mi'"]],
      body: [['lib.ts', 'return n + unit;', 'return unit + n;']],
    },
  },
  {
    name: 'merged-declaration',
    lib: L(
      'function build() { return build.defaults.size; }',
      'namespace build { export const defaults = { size: 3 }; }',
      'export interface Opts { a: number }',
      'export function probe() { const o: Opts = { a: 1 } as Opts; return build() + o.a; }',
    ),
    files: {
      'aug.ts':
        "import type {} from './lib';\ndeclare module './lib' { interface Opts { b?: number } }\n",
    },
    want: '4',
    edits: {
      init: [['lib.ts', 'size: 3', 'size: 4']],
      types: [['aug.ts', 'b?: number', 'b?: number; c?: string']],
    },
  },
  {
    name: 'satisfies-as-const',
    lib: L(
      'const TABLE = { a: 1, b: 2 } as const satisfies Record<string, number>;',
      'export function probe() { return TABLE.b; }',
    ),
    want: '2',
    edits: {
      init: [['lib.ts', 'b: 2', 'b: 3']],
      types: [['lib.ts', ' as const satisfies Record<string, number>', '']],
    },
  },
  {
    name: 'overloads',
    lib: L(
      'export function pick(x: string): string;',
      'export function pick(x: number): number;',
      'export function pick(x: unknown) { return x; }',
      "export function probe() { return pick('o'); }",
    ),
    want: "'o'",
    edits: {
      types: [
        [
          'lib.ts',
          'export function pick(x: number): number;',
          'export function pick(x: number): number;\nexport function pick(x: boolean): boolean;',
        ],
      ],
      body: [['lib.ts', 'return x;', 'return [x];']],
    },
  },
];

const OBSERVED: Way[] = [
  {
    name: 'seen-function-length',
    lib: L(
      'function f(a: number, b = 1) { return a + b; }',
      'export function probe() { return f.length; }',
    ),
    want: '1',
    edits: {
      init: [['lib.ts', 'b = 1', 'b = 2']],
      kind: [['lib.ts', 'f(a: number, b = 1)', 'f(a = 0, b = 1)']],
      key: [
        ['lib.ts', 'f(a: number, b = 1)', 'f(a: number, b: number, c = 1)'],
      ],
    },
  },
  {
    name: 'seen-function-name',
    lib: L(
      'const f = function inner() { return 0; };',
      'export function probe() { return f.name; }',
    ),
    want: "'inner'",
    edits: {
      key: [['lib.ts', 'function inner()', 'function outer()']],
      kind: [['lib.ts', 'function inner() { return 0; }', '() => 0']],
    },
  },
  {
    name: 'seen-arrow-or-not',
    lib: L(
      'const f = function () { return 0; };',
      "export function probe() { return 'prototype' in f; }",
    ),
    want: 'true',
    edits: { kind: [['lib.ts', 'function () { return 0; }', '() => 0']] },
  },
  {
    name: 'seen-getter-or-method',
    lib: L(
      'class C { get v() { return 1; } }',
      "export function probe() { return typeof Object.getOwnPropertyDescriptor(C.prototype, 'v')!.get; }",
    ),
    want: "'function'",
    edits: {
      kind: [['lib.ts', 'get v()', 'v()']],
      key: [['lib.ts', 'get v()', 'get w()']],
    },
  },
  {
    name: 'seen-setter-or-getter',
    lib: L(
      'class C { set v(_x: number) {} }',
      "export function probe() { const d = Object.getOwnPropertyDescriptor(C.prototype, 'v')!; return [typeof d.get, typeof d.set]; }",
    ),
    want: "['undefined', 'function']",
    edits: {
      kind: [['lib.ts', 'set v(_x: number) {}', 'get v() { return 0; }']],
    },
  },
  {
    name: 'seen-static-or-not',
    lib: L(
      'class C { static m() { return 1; } }',
      'export function probe() { return [typeof (C as any).m, typeof (C.prototype as any).m]; }',
    ),
    want: "['function', 'undefined']",
    edits: { kind: [['lib.ts', 'static m()', 'm()']] },
  },
  {
    name: 'seen-async-method',
    lib: L(
      'class C { async m() { return 1; } }',
      'export function probe() { return C.prototype.m.constructor.name; }',
    ),
    want: "'AsyncFunction'",
    edits: { kind: [['lib.ts', 'async m()', 'm()']] },
  },
  {
    name: 'seen-generator-method',
    lib: L(
      'const o = { *m() { yield 1; } };',
      'export function probe() { return o.m.constructor.name; }',
    ),
    want: "'GeneratorFunction'",
    edits: { kind: [['lib.ts', '*m() { yield 1; }', 'm() { return 1; }']] },
  },
  {
    name: 'seen-generator-function',
    lib: L(
      'function* g() { yield 1; }',
      'export function probe() { return Object.getPrototypeOf(g).constructor.name; }',
    ),
    want: "'GeneratorFunction'",
    edits: {
      kind: [
        ['lib.ts', 'function* g() { yield 1; }', 'function g() { return 1; }'],
      ],
    },
  },
  {
    name: 'seen-method-names',
    lib: L(
      'class C { a() {} b() {} }',
      'export function probe() { return Object.getOwnPropertyNames(C.prototype); }',
    ),
    want: "['constructor', 'a', 'b']",
    edits: {
      within: [['lib.ts', 'a() {} b() {}', 'b() {} a() {}']],
      key: [['lib.ts', 'b() {}', 'c() {}']],
    },
  },
  {
    name: 'seen-method-arity',
    lib: L(
      'class C { m(a: number, b?: number) { return [a, b]; } }',
      'export function probe() { return C.prototype.m.length; }',
    ),
    want: '2',
    edits: {
      kind: [
        ['lib.ts', 'm(a: number, b?: number)', 'm(a: number, ...b: number[])'],
      ],
    },
  },
  {
    name: 'seen-base-class',
    lib: L(
      'class A {}',
      'class B {}',
      'class C extends A {}',
      'export function probe() { return Object.getPrototypeOf(C) === A; }',
    ),
    want: 'true',
    edits: {
      key: [['lib.ts', 'class C extends A {}', 'class C extends B {}']],
    },
  },
  {
    name: 'seen-field-names',
    lib: L(
      'class C { x = 0; y = 0; }',
      'export function probe() { return Object.keys(new C()); }',
    ),
    want: "['x', 'y']",
    edits: {
      within: [['lib.ts', 'x = 0; y = 0;', 'y = 0; x = 0;']],
      kind: [['lib.ts', 'y = 0;', 'static y = 0;']],
    },
  },
  {
    name: 'seen-getter-in-literal-keys',
    lib: L(
      'const o = { a: 1, get b() { return 2; } };',
      'export function probe() { return Object.entries(Object.getOwnPropertyDescriptors(o)).map(([k, d]) => k + (d.get ? ":get" : ":value")); }',
    ),
    want: "['a:value', 'b:get']",
    edits: { kind: [['lib.ts', 'get b() { return 2; }', 'b: 2']] },
  },
  {
    name: 'seen-symbol-description',
    lib: L(
      "const K = Symbol('k');",
      'export function probe() { return K.description; }',
    ),
    want: "'k'",
    edits: { init: [['lib.ts', "Symbol('k')", "Symbol('j')"]] },
  },
];

const REEXPORTS: Way[] = [
  {
    name: 'reexported-const',
    lib: L(
      "import { LIMIT } from './re';",
      'export function probe() { return LIMIT; }',
    ),
    files: {
      're.ts': "export { LIMIT } from './limits';\n",
      'limits.ts': 'export const LIMIT = 3;\nexport const OTHER = 9;\n',
    },
    want: '3',
    edits: {
      init: [['limits.ts', 'LIMIT = 3', 'LIMIT = 4']],
      key: [['re.ts', '{ LIMIT }', '{ OTHER as LIMIT }']],
      away: [
        ['deeper.ts', '', 'export const LIMIT = 3;\n'],
        [
          'limits.ts',
          'export const LIMIT = 3;',
          "export { LIMIT } from './deeper';",
        ],
      ],
    },
  },
  {
    name: 'star-exported-const',
    lib: L(
      "import { LIMIT } from './re';",
      'export function probe() { return LIMIT; }',
    ),
    files: {
      're.ts': "export * from './limits';\n",
      'limits.ts': 'export const LIMIT = 3;\n',
    },
    want: '3',
    edits: {
      init: [['limits.ts', 'LIMIT = 3', 'LIMIT = 4']],
      key: [['limits.ts', 'LIMIT = 3', 'LIMITS = 3']],
    },
  },
  {
    name: 'star-first-wins',
    lib: L(
      "import { LIMIT } from './re';",
      'export function probe() { return LIMIT; }',
    ),
    files: {
      're.ts': "export * from './one';\nexport * from './two';\n",
      'one.ts': 'export const LIMIT = 1;\n',
      'two.ts': 'export const LIMIT = 2;\n',
    },
    want: '1',
    edits: {
      within: [
        [
          're.ts',
          "export * from './one';\nexport * from './two';",
          "export * from './two';\nexport * from './one';",
        ],
      ],
      init: [['one.ts', 'LIMIT = 1', 'LIMIT = 5']],
      delete: [['one.ts', '', 'export const OTHER = 1;\n']],
    },
  },
];

export const WAYS: readonly Way[] = [
  ...PROTOTYPES,
  ...SYMBOLS,
  ...ACCESSORS,
  ...PROXIES,
  ...CONVERSIONS,
  ...TEMPLATES,
  ...GENERATORS,
  ...BUILTINS,
  ...CLASSES,
  ...FUNCTIONS,
  ...TYPES,
  ...OBSERVED,
  ...REEXPORTS,
];

/** What the tool would decide for the project now, as `alibi why` prints it. */
export async function why(
  dir: string,
  wholeFile: string[] = [],
): Promise<string[]> {
  const n = ++runs;
  const v = await createVitest(
    { root: dir, config: false, watch: false, run: true, reporters: [] },
    {
      plugins: [alibi({ wholeFile })],
      cacheDir: `${dir}.vite${n}`,
      logLevel: 'silent',
      test: { include: ['**/*.spec.ts'], fsModuleCache: false, pool: 'forks' },
    },
  );
  try {
    const got = await Session.existing(v)!.preview(
      await v.globTestSpecifications(),
    );
    return whyText(got, dir);
  } finally {
    await v.close();
  }
}
