import {
  classTotal,
  knownGlobals,
  primitive,
  total,
  type Atom,
  type Verdict,
} from './forms';
import { parse } from './parse';
import { scope } from './scope';
import {
  ALL,
  BUN,
  NODE,
  pick,
  put,
  rng,
  read,
  run,
  VITEST,
  scratch,
  type Run,
} from './oracle.support';

const ENGINE = [
  'undefined',
  'NaN',
  'Infinity',
  'globalThis',
  'Object',
  'Function',
  'Array',
  'Number',
  'String',
  'Boolean',
  'Symbol',
  'BigInt',
  'Math',
  'JSON',
  'Reflect',
  'Proxy',
  'Promise',
  'Map',
  'Set',
  'WeakMap',
  'WeakSet',
  'WeakRef',
  'Date',
  'RegExp',
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'EvalError',
  'URIError',
  'AggregateError',
  'parseInt',
  'parseFloat',
  'isNaN',
  'isFinite',
  'console',
];
const RUNNER = [
  'test',
  'it',
  'describe',
  'expect',
  'vi',
  'beforeAll',
  'afterAll',
  'beforeEach',
  'afterEach',
];
const O = { known: new Set(ENGINE), runnerGlobals: false };

const LIB = './lib.mjs';
const PRIMITIVE_EXPORTS = new Set(['q0', 'q1', 'q2', 'q3']);
const CLASS_EXPORTS = new Set(['C', 'CS']);

const holds = (a: Atom): boolean =>
  a.from === LIB &&
  (a.k === 'settled' ||
    (a.k === 'primitive' && PRIMITIVE_EXPORTS.has(a.name)) ||
    (a.k === 'class' && CLASS_EXPORTS.has(a.name)));
const accepted = (v: Verdict): boolean => v !== false && v.every(holds);

const HELPER = `export const ran = (w) => {
  globalThis.__ran = (globalThis.__ran ?? 0) + 1;
  throw new Error('HOSTILE RAN ' + w);
};
const meta = new Proxy({}, { get: (_, trap) => () => ran('trap ' + String(trap)) });
export function mk(kind) {
  switch (kind % 5) {
    case 0: return new Proxy({}, meta);
    case 1: return { toString() { ran('toString'); }, valueOf() { ran('valueOf'); }, [Symbol.toPrimitive]() { ran('toPrimitive'); } };
    case 2: { const r = Proxy.revocable({}, {}); r.revoke(); return r.proxy; }
    case 3: return Symbol('hostile');
    default: return 10n;
  }
}
Object.defineProperty(globalThis, 'hostileGlobal', { configurable: true, get() { ran('hostileGlobal'); } });
`;

const LIB_TEXT = `import { mk, ran } from './h.mjs';
export const e0 = mk(0), e1 = mk(1), e2 = mk(2), e3 = mk(3), e4 = mk(4);
export const q0 = 1, q1 = 'q', q2 = true, q3 = null;
export class C {}
export class CS { static set x(v) { ran('CS setter'); } }
export let le = mk(1);
export default mk(0);
export function fe() { ran('fe'); }
`;

const IMPORTS = `import { mk, ran } from './h.mjs';
import { e0 as ie0, e1 as ie1, e2 as ie2, e3 as ie3, e4 as ie4, q0 as iq0, q1 as iq1, q2 as iq2, q3 as iq3, C as ic, CS as ics, le as ilet, fe as ife } from '${LIB}';
import idef from '${LIB}';
import * as ins from '${LIB}';`;

const PRIMS = [
  '1',
  '0',
  '-1',
  '1.5',
  "'s'",
  "''",
  "'__proto__'",
  "'toString'",
  'true',
  'false',
  'null',
  'undefined',
  'NaN',
  'Infinity',
  '1e308',
];

type Decl = { name: string; text: string; deps: string[] };

function decls(r: () => number): Decl[] {
  const k = (): number => Math.floor(r() * 5);
  return [
    { name: 'p0', text: `const p0 = ${pick(r, PRIMS)};`, deps: [] },
    { name: 'p1', text: `const p1 = ${pick(r, PRIMS)};`, deps: [] },
    { name: 'p2', text: `const p2 = ${pick(r, PRIMS)};`, deps: [] },
    { name: 'pc', text: 'const pc = `${p0}!` + p1;', deps: ['p0', 'p1'] },
    { name: 'h0', text: `const h0 = mk(${k()});`, deps: [] },
    { name: 'h1', text: `const h1 = mk(${k()});`, deps: [] },
    { name: 'l0', text: `let l0 = mk(${k()});`, deps: [] },
    { name: 'v0', text: `var v0 = mk(${k()});`, deps: [] },
    { name: 'fn0', text: "function fn0() { ran('fn0'); }", deps: [] },
    {
      name: 'k0',
      text: "class k0 { static [Symbol.toPrimitive]() { ran('k0'); } static toString() { ran('k0'); } static valueOf() { ran('k0'); } }",
      deps: [],
    },
    { name: 'kp', text: 'class kp {}', deps: [] },
    { name: 'kp2', text: 'class kp2 {}', deps: [] },
    { name: 'kp2x', text: `kp2 = mk(${k()});`, deps: ['kp2'] },
    { name: 'dp', text: 'const { dp } = { dp: 1 };', deps: [] },
    { name: 'lp', text: `let lp = ${pick(r, PRIMS)};`, deps: [] },
    { name: 'lpx', text: `lp = mk(${k()});`, deps: ['lp'] },
  ];
}

const NAMES = [
  'p0',
  'p1',
  'p2',
  'pc',
  'h0',
  'h1',
  'l0',
  'lp',
  'v0',
  'fn0',
  'k0',
  'kp',
  'kp2',
  'dp',
  'ie0',
  'ie1',
  'ie2',
  'ie3',
  'ie4',
  'iq0',
  'iq1',
  'iq2',
  'iq3',
  'ic',
  'ilet',
  'ife',
  'idef',
  'ins',
  'undefined',
  'NaN',
  'Infinity',
  'Symbol',
  'Map',
  'Object',
  'Math',
  'globalThis',
  'console',
  'hostileGlobal',
  'unk',
];

const BINARY = [
  '+',
  '-',
  '*',
  '/',
  '%',
  '**',
  '&',
  '|',
  '^',
  '<<',
  '>>',
  '>>>',
  '<',
  '>',
  '<=',
  '>=',
  '==',
  '!=',
  '===',
  '!==',
];

type Gen = { text: string; row: string };

function expr(r: () => number, depth: number): Gen {
  const sub = (): string => expr(r, depth - 1).text;
  const leaf = depth <= 0;
  const rows: Array<[string, () => string]> = [
    ['number', () => pick(r, ['1', '0', '2.5', '0x10'])],
    ['string', () => pick(r, ["'a'", "''", "'__proto__'"])],
    ['boolean', () => pick(r, ['true', 'false'])],
    ['null', () => 'null'],
    ['bigint', () => '1n'],
    ['regex', () => pick(r, ['/a/g', '/(?:b)+/'])],
    ['name', () => pick(r, NAMES)],
    [
      'ns-member',
      () =>
        `ins.${pick(r, ['e0', 'e1', 'q0', 'q1', 'C', 'le', 'missing', 'default'])}`,
    ],
  ];
  if (!leaf)
    rows.push(
      ['function', () => `(function () { return ${sub()}; })`],
      ['arrow', () => `(() => ${sub()})`],
      [
        'template',
        () =>
          r() < 0.5 ? `\`a\${${sub()}}b\`` : `\`\${${sub()}}\${${sub()}}\``,
      ],
      [
        'object',
        () =>
          `({ ${Array.from({ length: 1 + Math.floor(r() * 3) }, () =>
            property(r, depth - 1),
          )
            .filter(
              (x, i, xs) =>
                !x.startsWith('__proto__:') ||
                xs.findIndex((y) => y.startsWith('__proto__:')) === i,
            )
            .join(', ')} })`,
      ],
      [
        'array',
        () =>
          `[${Array.from({ length: Math.floor(r() * 3) }, () => (r() < 0.15 ? '' : r() < 0.1 ? `...${sub()}` : sub())).join(', ')}]`,
      ],
      ['conditional', () => `(${sub()} ? ${sub()} : ${sub()})`],
      ['logical', () => `(${sub()} ${pick(r, ['&&', '||', '??'])} ${sub()})`],
      ['binary', () => `(${sub()} ${pick(r, BINARY)} ${sub()})`],
      ['unary', () => `(${pick(r, ['-', '+', '!', '~'])}(${sub()}))`],
      ['typeof', () => `(typeof (${sub()}))`],
      ['void', () => `(void (${sub()}))`],
      ['symbol', () => (r() < 0.4 ? 'Symbol()' : `Symbol(${sub()})`)],
      [
        'collection',
        () => `new ${pick(r, ['Map', 'Set', 'WeakMap', 'WeakSet'])}()`,
      ],
      [
        'refused: collection with argument',
        () => `new ${pick(r, ['Map', 'Set'])}(${sub()})`,
      ],
      ['refused: in', () => `(${sub()} in ${sub()})`],
      ['refused: instanceof', () => `(${sub()} instanceof ${sub()})`],
      [
        'refused: member',
        () => `${pick(r, NAMES)}.${pick(r, ['x', 'length', 'name'])}`,
      ],
      [
        'refused: computed ns member',
        () => `ins[${pick(r, ["'e0'", "'q0'"])}]`,
      ],
      ['refused: optional', () => `${pick(r, NAMES)}?.x`],
      [
        'refused: call',
        () =>
          `${pick(r, ['Object', 'String', 'Math.max', 'fn0', 'Symbol.for'])}(${sub()})`,
      ],
      ['refused: tagged template', () => `String.raw\`a\${${sub()}}\``],
      ['refused: class expression', () => 'class {}'],
      ['refused: this', () => 'this'],
      ['refused: sequence', () => `(${sub()}, ${sub()})`],
      ['refused: delete', () => `(delete ${pick(r, ['h0', 'p0'])}.x)`],
    );
  const [row, make] = pick(r, rows);
  return { row, text: make() };
}

function property(r: () => number, depth: number): string {
  const v = (): string => expr(r, depth).text;
  return pick(r, [
    () => `k: ${v()}`,
    () => `'a b': ${v()}`,
    () => `1: ${v()}`,
    () => `__proto__: ${v()}`,
    () => pick(r, ['p0', 'h0', 'l0', 'ie0', 'iq0', 'unk', 'hostileGlobal']),
    () => `m() { return ${v()}; }`,
    () => `get g() { return ${v()}; }`,
    () => 'set s(x) {}',
    () => `...${v()}`,
    () => `[${v()}]: 1`,
  ])();
}

function classExpr(r: () => number, depth: number): Gen {
  const base = pick(r, [
    '',
    '',
    'kp',
    'kp2',
    'k0',
    'fn0',
    'h0',
    'l0',
    'v0',
    'ic',
    'ie0',
    'ife',
    'idef',
    'ilet',
    'ins.C',
    'null',
    'Object',
    'Map',
    'unk',
    'hostileGlobal',
  ]);
  const features: string[] = [];
  const member = (): string => {
    const e = (): string => expr(r, depth).text;
    const [name, text] = pick(r, [
      ['static field', () => `static s${features.length} = ${e()};`],
      ['instance field', () => `f${features.length} = ${e()};`],
      ['method', () => `m${features.length}() { return ${e()}; }`],
      [
        'static method',
        () => `static sm${features.length}() { return ${e()}; }`,
      ],
      ['getter', () => `get g${features.length}() { return 1; }`],
      ['static block', () => `static { void (${e()}); }`],
      ['computed method', () => `[${e()}]() {}`],
      ['computed static field', () => `static [${e()}] = 1;`],
      ['private field', () => `#p${features.length} = ${e()};`],
      ['static private field', () => `static #sp${features.length} = ${e()};`],
    ] as Array<[string, () => string]>);
    features.push(name);
    return text();
  };
  const body = Array.from({ length: Math.floor(r() * 4) }, member).join(' ');
  const row = `extends ${base === '' ? '(none)' : base}${features.length > 0 ? '; ' + [...new Set(features)].sort().join(', ') : ''}`;
  return {
    row,
    text: `class __T${base === '' ? '' : ` extends ${base}`} { ${body} }`,
  };
}

type Place = 'first' | 'last' | 'random';

const PINNED = [
  'lp',
  '(lp + 1)',
  '`${lp}`',
  'l0',
  '(l0 + 1)',
  'pc',
  '(pc + p2)',
  '`${p0}${p1}`',
  '(-p1)',
  '(p0 in p1)',
  '(p0 instanceof Object)',
  '`${iq0}`',
  '(-iq1)',
  '(iq2 + ie0)',
  'ins.e0',
  'ins.q0',
  '(ins.q0 + 1)',
  'Symbol(p0)',
  'Symbol(lp)',
  'new Map()',
  'new WeakSet()',
  '(typeof unk)',
  'unk',
  'hostileGlobal',
  'kp2',
  'dp',
  '(dp + 1)',
  '(v0 ? p0 : p1)',
  '({ k: h0, m() {}, get g() { return 1; } })',
  '[h0, , l0]',
  'fn0',
  'idef',
  '(idef + 1)',
  '(delete ins.e0)',
  'Symbol(p0, unk)',
  'Symbol(p0, h0.x)',
];
const PINNED_CLASSES = [
  'class __T extends kp {}',
  'class __T extends kp2 {}',
  'class __T extends ic {}',
  'class __T extends ie0 {}',
  'class __T extends h0 {}',
  'class __T { static s = l0; }',
  'class __T { static s = (lp + 1); }',
  'class __T { static { void 0; } }',
  'class __T { [p0]() {} }',
  'class __T extends null {}',
  'class __T { static s = __T; }',
  'class __T extends __T {}',
  'class __T extends ins {}',
];

function module(
  r: () => number,
  statement: string,
  place: Place,
  extra: Decl[] = [],
): string {
  const list = [...decls(r), ...extra];
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [list[i], list[j]] = [list[j] as Decl, list[i] as Decl];
  }
  for (let moved = true; moved;) {
    moved = false;
    for (let i = 0; i < list.length && !moved; i++) {
      const d = list[i] as Decl;
      const late = Math.max(
        ...d.deps.map((n) => list.findIndex((x) => x.name === n)),
      );
      if (late > i) {
        list.splice(i, 1);
        list.splice(late, 0, d);
        moved = true;
      }
    }
  }
  const pos =
    place === 'first'
      ? 0
      : place === 'last'
        ? list.length
        : Math.floor(r() * (list.length + 1));
  const lines = list.map((d) => d.text);
  lines.splice(
    pos,
    0,
    'globalThis.__phase = 1;',
    statement,
    'globalThis.__phase = 2;',
  );
  return `${IMPORTS}\n${lines.join('\n')}\n`;
}

type Case = {
  file: string;
  row: string;
  expr: string;
  verdict: Verdict;
  prim: Verdict;
};

type Outcome = {
  f: string;
  load: 'ok' | 'throw';
  phase: number;
  ran: number;
  err?: string;
  probes?: Record<string, string>;
};

const DRIVER = `import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const files = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const probes = [['String', (x) => String(x)], ['template', (x) => \`\${x}\`], ['plus string', (x) => x + ''], ['plus 1', (x) => x + 1], ['minus', (x) => -x], ['key', (x) => ({})[x]]];
for (const f of files) {
  globalThis.__phase = 0; globalThis.__ran = 0;
  const r = { f };
  try {
    const m = await import(pathToFileURL(f).href);
    Object.assign(r, { load: 'ok', phase: globalThis.__phase, ran: globalThis.__ran, probes: {} });
    if ('__t' in m) for (const [k, p] of probes) {
      const before = globalThis.__ran;
      try { p(m.__t); r.probes[k] = globalThis.__ran === before ? 'ok' : 'ran'; }
      catch (e) { r.probes[k] = 'throw ' + String(e && e.message || e).slice(0, 80); }
    }
  } catch (e) {
    Object.assign(r, { load: 'throw', phase: globalThis.__phase, ran: globalThis.__ran, err: String(e && e.message || e).slice(0, 160) });
  }
  console.log(JSON.stringify(r));
}
`;

const at = (
  program: { body: unknown[] },
  test: (s: Record<string, unknown>) => boolean,
): number => program.body.findIndex((s) => test(s as Record<string, unknown>));

function makeCases(
  kind: 'total' | 'class',
  count: number,
  seed: number,
  dir: string,
): Case[] {
  const r = rng(seed);
  const places: Place[] = ALL ? ['first', 'last', 'random'] : ['random'];
  const cases: Case[] = [];
  const pinned: Gen[] = (kind === 'total' ? PINNED : PINNED_CLASSES).map(
    (text) => ({ row: 'pinned', text }),
  );
  for (let i = 0; cases.length < count; i++) {
    const g =
      pinned[i] ??
      (kind === 'total'
        ? expr(r, 1 + Math.floor(r() * 4))
        : classExpr(r, Math.floor(r() * 3)));
    for (const place of i < pinned.length
      ? (['first', 'last', 'random'] as Place[])
      : places) {
      const statement =
        kind === 'total' ? `export const __t = ${g.text};` : g.text;
      const text = module(r, statement, place);
      const file = put(`${dir}/${kind}-${seed}-${cases.length}.mjs`, text);
      const parsed = parse(file, text);
      if (parsed === undefined)
        throw new Error(`generated module does not parse: ${file}`);
      const s = scope(parsed);
      const program = parsed.program as unknown as { body: unknown[] };
      if (kind === 'total') {
        const index = at(
          program,
          (st) => st['type'] === 'ExportNamedDeclaration',
        );
        const stmt = program.body[index] as {
          declaration: { declarations: Array<{ init: object }> };
        };
        const init = stmt.declaration.declarations[0]?.init as object;
        cases.push({
          file,
          row: g.row,
          expr: g.text,
          verdict: total(init, s, index, O),
          prim: primitive(init, s, O),
        });
      } else {
        const index = at(
          program,
          (st) =>
            st['type'] === 'ClassDeclaration' &&
            (st['id'] as { name: string }).name === '__T',
        );
        cases.push({
          file,
          row: g.row,
          expr: g.text,
          verdict: classTotal(program.body[index] as object, s, index, O),
          prim: false,
        });
      }
    }
  }
  return cases;
}

function execute(
  engine: string,
  cases: Case[],
  dir: string,
): Map<string, Outcome> {
  const list = put(
    `${dir}/list-${cases.length}.json`,
    JSON.stringify(cases.map((c) => c.file)),
  );
  const driver = put(`${dir}/driver.mjs`, DRIVER);
  const out: Run = run(engine, [driver, list], dir, 600_000);
  const results = new Map<string, Outcome>();
  for (const line of out.out.split('\n'))
    if (line.startsWith('{')) {
      const o = JSON.parse(line) as Outcome;
      results.set(o.f, o);
    }
  if (results.size !== cases.length)
    throw new Error(
      `${engine}: ${results.size} of ${cases.length} results; status ${out.status}; ${out.err.slice(0, 600)}`,
    );
  return results;
}

type Row = {
  generated: number;
  accepted: number;
  refused: number;
  refusedSafe: number;
  acceptedUnsafe: number;
};

function judge(
  kind: 'total' | 'class',
  cases: Case[],
  engines: Map<string, Map<string, Outcome>>,
) {
  const rows: Record<string, Row> = {};
  const prim: Record<string, Row> = {};
  const findings: string[] = [];
  const setup: string[] = [];
  for (const c of cases) {
    const ok = accepted(c.verdict);
    let safe = true;
    let primSafe = true;
    let loaded = true;
    for (const [engine, results] of engines) {
      const o = results.get(c.file) as Outcome;
      if (o.load === 'throw' && o.phase === 0)
        setup.push(`${engine} ${c.file}: ${o.err}`);
      const unsafe = o.load === 'throw' || o.ran > 0 || o.phase !== 2;
      if (unsafe) {
        safe = false;
        loaded = false;
      }
      if (ok && unsafe)
        findings.push(
          `${kind} accepted ${JSON.stringify(c.verdict)} but ${engine} ${o.load === 'throw' ? `threw "${o.err}"` : `ran hostile code ${o.ran} times`}: ${c.expr}\n  module ${c.file}`,
        );
      const bad = Object.entries(o.probes ?? {}).filter(([, v]) => v !== 'ok');
      if (bad.length > 0) primSafe = false;
      if (
        kind === 'total' &&
        accepted(c.prim) &&
        o.load === 'ok' &&
        bad.length > 0
      )
        findings.push(
          `primitive accepted ${JSON.stringify(c.prim)} but ${engine} probes ${JSON.stringify(Object.fromEntries(bad))}: ${c.expr}\n  module ${c.file}`,
        );
    }
    const row = (rows[c.row] ??= {
      generated: 0,
      accepted: 0,
      refused: 0,
      refusedSafe: 0,
      acceptedUnsafe: 0,
    });
    row.generated++;
    if (ok) row.accepted++;
    else row.refused++;
    if (!ok && safe) row.refusedSafe++;
    if (ok && !safe) row.acceptedUnsafe++;
    if (kind === 'total' && loaded) {
      const p = (prim[c.row] ??= {
        generated: 0,
        accepted: 0,
        refused: 0,
        refusedSafe: 0,
        acceptedUnsafe: 0,
      });
      const pOk = accepted(c.prim);
      p.generated++;
      if (pOk) p.accepted++;
      else p.refused++;
      if (!pOk && primSafe) p.refusedSafe++;
      if (pOk && !primSafe) p.acceptedUnsafe++;
    }
  }
  return { rows, prim, findings, setup };
}

function oracle(kind: 'total' | 'class', count: number, seed: number) {
  const dir = scratch('gen', `${kind}-${seed}-${ALL ? 'all' : 'sample'}`);
  put(`${dir}/h.mjs`, HELPER);
  put(`${dir}/lib.mjs`, LIB_TEXT);
  const cases = makeCases(kind, count, seed, dir);
  const engines = new Map([
    ['node', execute(NODE, cases, dir)],
    ['bun', execute(BUN, cases, dir)],
  ]);
  const j = judge(kind, cases, engines);
  put(
    `${dir}/report.json`,
    JSON.stringify(
      {
        cases: cases.length,
        rows: j.rows,
        primitive: j.prim,
        findings: j.findings,
      },
      null,
      2,
    ),
  );
  return { cases, ...j };
}

const SEED = Number(process.env['ALIBI_ORACLE_SEED'] ?? 20261126);

describe('forms against node and bun: what is accepted loads without a throw and runs no hostile code', () => {
  it('knownGlobals is the list of the text', () => {
    expect([...knownGlobals(false)].sort()).toEqual([...ENGINE].sort());
    expect([...knownGlobals(true)].sort()).toEqual(
      [...ENGINE, ...RUNNER].sort(),
    );
  });

  it(
    `total and primitive over ${ALL ? 'all' : 'a sample of'} generated expressions`,
    () => {
      const r = oracle('total', ALL ? 18_000 : 300, SEED);
      expect(r.setup).toEqual([]);
      expect(r.findings).toEqual([]);
      expect(
        Object.values(r.rows).reduce((n, row) => n + row.accepted, 0),
      ).toBeGreaterThan(r.cases.length / 10);
    },
    ALL ? 1_800_000 : 60_000,
  );

  it(
    `classTotal over ${ALL ? 'all' : 'a sample of'} generated class declarations`,
    () => {
      const r = oracle('class', ALL ? 6_000 : 100, SEED + 1);
      expect(r.setup).toEqual([]);
      expect(r.findings).toEqual([]);
      expect(
        Object.values(r.rows).reduce((n, row) => n + row.accepted, 0),
      ).toBeGreaterThan(0);
    },
    ALL ? 1_800_000 : 60_000,
  );

  it('primitive ends on a loop of constants, and says false', () => {
    const text = 'const a = b + 1;\nconst b = a + 1;\nexport const t = a;\n';
    const parsed = parse('loop.mjs', text);
    if (parsed === undefined) throw new Error('does not parse');
    const s = scope(parsed);
    const body = (
      parsed.program as unknown as {
        body: Array<{
          declaration?: { declarations: Array<{ init: object }> };
        }>;
      }
    ).body;
    const init = body[2]?.declaration?.declarations[0]?.init as object;
    expect(primitive(init, s, O)).toBe(false);
  });
});

const S = 'const a = 1;\nlet b = {};\n';
const SETTLED = { k: 'settled', from: './m.mjs' };
const ACCEPT: Array<[string, string, unknown[]]> = [
  ['number', '1', []],
  ['string', "'s'", []],
  ['boolean', 'true', []],
  ['null', 'null', []],
  ['bigint', '1n', []],
  ['regex', '/a/g', []],
  ['function', 'function () { return b; }', []],
  ['arrow', '() => b', []],
  ['template', '`x${a}y${a}`', []],
  [
    'object',
    '{ k: b, b, m() {}, get g() { return 1; }, set s(v) {}, 1: a, "q": a }',
    [],
  ],
  ['array', '[a, , b]', []],
  ['conditional', 'b ? a : b', []],
  ...['&&', '||', '??'].map((op): [string, string, unknown[]] => [
    `logical ${op}`,
    `b ${op} a`,
    [],
  ]),
  ...BINARY.map((op): [string, string, unknown[]] => [
    `binary ${op}`,
    `a ${op} a`,
    [],
  ]),
  ...['-', '+', '!', '~'].map((op): [string, string, unknown[]] => [
    `unary ${op}`,
    `${op}a`,
    [],
  ]),
  ['typeof', 'typeof b', []],
  ['void', 'void b', []],
  ['name: a function declared later', 'f', []],
  ['name: an earlier let', 'b', []],
  ['name: a known global', 'Math', []],
  ['name: an import', 'x', [SETTLED]],
  ['name: a default import', 'd', [SETTLED]],
  ['namespace member', 'ns.x', [SETTLED]],
  ['Symbol()', 'Symbol()', []],
  ['Symbol(a)', 'Symbol(a)', []],
  ...['Map', 'Set', 'WeakMap', 'WeakSet'].map(
    (c): [string, string, unknown[]] => [`new ${c}()`, `new ${c}()`, []],
  ),
  [
    'a primitive import in a sum',
    'p + 1',
    [SETTLED, { k: 'primitive', from: './m.mjs', name: 'p' }],
  ],
  [
    'a renamed primitive import',
    '`${q}`',
    [SETTLED, { k: 'primitive', from: './m.mjs', name: 'p' }],
  ],
  ['a const chain', '`${c2}`', []],
  ['primitive globals', 'undefined + NaN + Infinity', []],
  ['primitive typeof', '-(typeof a)', []],
  ['primitive conditional', '(a ? a : a) + 1', []],
  ['primitive logical', '(a && a) + (a ?? a)', []],
  ['primitive void', '(void a) + 1', []],
];
const CLASS_ACCEPT: Array<[string, string, unknown[]]> = [
  [
    'no base, members of every kind',
    'class T { static s = 1; static t; f = b; m() {} get g() { return 1; } static sm() {} #p = 1; static #q = a; }',
    [],
  ],
  ['an earlier class', 'class T extends K {}', []],
  [
    'an imported class',
    'class T extends C {}',
    [SETTLED, { k: 'class', from: './m.mjs', name: 'C' }],
  ],
];
const CLASS_REFUSE: Array<[string, string, unknown]> = [
  ['a namespace import as the base', 'class T extends ns {}', false],
  ['a default import as the base', 'class T extends d {}', false],
];
const MODULE = `import { x, p, p as q, C } from './m.mjs';\nimport d from './m.mjs';\nimport * as ns from './m.mjs';\n${S}const c1 = a + 'x';\nconst c2 = c1 + a;\nclass K {}\n`;

describe('forms accept every row of their tables (a refusal there is a lost row)', () => {
  const check = (
    kind: 'total' | 'class',
    [label, e, want]: [string, string, unknown[]],
    i: number,
  ) => {
    const dir = scratch('accept');
    put(
      `${dir}/m.mjs`,
      "export const x = {}, p = 'p';\nexport class C {}\nexport default {};\n",
    );
    const statement = kind === 'total' ? `export const t = ${e};` : e;
    const text = `${MODULE}${statement}\nfunction f() {}\n`;
    const file = put(`${dir}/${kind}-${i}.mjs`, text);
    const parsed = parse(file, text);
    if (parsed === undefined) throw new Error(`does not parse: ${text}`);
    const s = scope(parsed);
    const body = (
      parsed.program as unknown as { body: Array<Record<string, unknown>> }
    ).body;
    const at = body.length - 2;
    const node = body[at] as Record<string, unknown>;
    const verdict =
      kind === 'total'
        ? total(
            (
              (node['declaration'] as { declarations: Array<{ init: object }> })
                .declarations[0] as { init: object }
            ).init,
            s,
            at,
            O,
          )
        : classTotal(node, s, at, O);
    return { label, verdict, want, file };
  };
  const loads = (got: Array<{ label: string; file: string }>): string[] => {
    const dir = scratch('accept');
    const cases = got.map(
      (g) =>
        ({
          file: g.file,
          row: g.label,
          expr: '',
          verdict: [],
          prim: false,
        }) as Case,
    );
    const results = execute(NODE, cases, dir);
    return got
      .filter((g) => results.get(g.file)?.load !== 'ok')
      .map((g) => g.label);
  };
  it('total, and node loads each', () => {
    const got = ACCEPT.map((c, i) => check('total', c, i));
    expect(loads(got)).toEqual([]);
    expect(Object.fromEntries(got.map((g) => [g.label, g.verdict]))).toEqual(
      Object.fromEntries(got.map((g) => [g.label, g.want])),
    );
  }, 120_000);
  it('classTotal, and node loads each', () => {
    const got = CLASS_ACCEPT.map((c, i) => check('class', c, i));
    expect(loads(got)).toEqual([]);
    expect(Object.fromEntries(got.map((g) => [g.label, g.verdict]))).toEqual(
      Object.fromEntries(got.map((g) => [g.label, g.want])),
    );
  }, 60_000);
  it('classTotal refuses a base that is a namespace or a default import', () => {
    const got = CLASS_REFUSE.map((c, i) =>
      check('class', [c[0], c[1], []], 100 + i),
    );
    expect(got.map((g) => g.verdict)).toEqual(CLASS_REFUSE.map(() => false));
  });
  it('primitive of each primitive row, and of a let, a pattern, a default import and a bigint', () => {
    const text = `${MODULE}const { dp } = { dp: 1 };\nconst { toString: ds } = 'x';\nexport const t = [\`\${a}\`, a + 1, -a, a ? a : a, a && a, typeof a, void a, a, undefined, p, q, b, dp, d, 1n, /a/, ns.x, ns, ds];\n`;
    const parsed = parse('prim.mjs', text);
    if (parsed === undefined) throw new Error('does not parse');
    const s = scope(parsed);
    const body = (
      parsed.program as unknown as { body: Array<Record<string, unknown>> }
    ).body;
    const arr =
      (
        body[body.length - 1]?.['declaration'] as
          | { declarations: Array<{ init: { elements: object[] } }> }
          | undefined
      )?.declarations[0]?.init.elements ?? [];
    const P = { k: 'primitive', from: './m.mjs', name: 'p' };
    expect(arr.map((e) => primitive(e, s, O))).toEqual([
      [],
      [],
      [],
      [],
      [],
      [],
      [],
      [],
      [],
      [P],
      [P],
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
    ]);
  });
});

describe('a class with an accessor member, which only bun runs', () => {
  it('is refused, static or not, over a hostile read or a literal (node and the pipeline do not load it; bun does)', () => {
    const dir = scratch('accessor');
    put(`${dir}/h.mjs`, HELPER);
    const verdicts = [
      'static accessor s = h0.x',
      'static accessor s = 1',
      'accessor s = 1',
    ].map((member, i) => {
      const text = `import { mk } from './h.mjs';\nconst h0 = mk(0);\nclass T { ${member}; }\nconsole.log('LOADED', T.name);\n`;
      const file = put(`${dir}/acc-${i}.mjs`, text);
      const parsed = parse(file, text);
      if (parsed === undefined) throw new Error('does not parse');
      const body = (parsed.program as unknown as { body: object[] }).body;
      const loaded = run(BUN, [file], dir).out.includes('LOADED');
      return [classTotal(body[2] as object, scope(parsed), 2, O), loaded];
    });
    expect(verdicts).toEqual([
      [false, false],
      [false, true],
      [false, true],
    ]);
  });
});

const DF_NAMES = [
  'x',
  'y',
  'name',
  'length',
  'caller',
  'arguments',
  'prototype',
  '__proto__',
  "'name'",
  "'x'",
  '1',
  'z',
];
const DF_BASES = [
  '',
  '',
  '',
  'kp',
  'kset',
  'kget',
  'kro',
  'kp2',
  'ic',
  'ics',
  'ie0',
  'null',
];
const DF_DECLS: Decl[] = [
  {
    name: 'kset',
    text: "class kset { static set x(v: unknown) { ran('kset x'); } static set y(v: unknown) { ran('kset y'); } }",
    deps: [],
  },
  {
    name: 'kget',
    text: 'class kget { static get x() { return 1; } }',
    deps: [],
  },
  { name: 'kro', text: 'class kro {}', deps: [] },
  {
    name: 'krox',
    text: "Object.defineProperty(kro, 'x', { value: 1, writable: false });",
    deps: ['kro'],
  },
];

const DF_PINNED = [
  'class __T { static x = 1; }',
  'class __T { static x = h0; static y; f = h0; }',
  "class __T { static name = 's'; }",
  'class __T { static length = 1; }',
  'class __T { static caller = 1; }',
  'class __T { static arguments = 1; }',
  'class __T { static __proto__ = h0; }',
  "class __T { static set x(v: unknown) { ran('own'); } static x = 1; }",
  'class __T { static get x() { return 1; } static x = 1; }',
  'class __T extends kp { static x = 1; }',
  'class __T extends kset { static x = 1; }',
  'class __T extends kget { static x = 1; }',
  'class __T extends kro { static x = 1; }',
  'class __T extends ics { static x = 1; }',
  'class __T extends kset { static x; }',
  'class __T extends kset { static x: number; }',
];

function dfClass(r: () => number): Gen {
  const base = pick(r, DF_BASES);
  const features: string[] = [];
  const member = (): string => {
    const n = pick(r, DF_NAMES);
    const e = (): string =>
      r() < 0.5
        ? pick(r, ['1', "'s'", 'p0', 'h0', 'l0', 'fn0', 'iq0'])
        : expr(r, 1).text;
    const [kind, text] = pick(r, [
      ['static field', () => `static ${n} = ${e()};`],
      ['static field, no initializer', () => `static ${n};`],
      ['static field, typed, no initializer', () => `static ${n}: number;`],
      [
        'own static setter',
        () => `static set ${n}(v: unknown) { ran('own setter'); }`,
      ],
      ['own static getter', () => `static get ${n}() { return 1; }`],
      ['instance field', () => `f${features.length} = ${e()};`],
      ['method', () => `m${features.length}() { return 1; }`],
    ] as Array<[string, () => string]>);
    features.push(kind);
    return text();
  };
  const body = Array.from({ length: 1 + Math.floor(r() * 4) }, member).join(
    ' ',
  );
  const row = `extends ${base === '' ? '(none)' : base}`;
  return {
    row: `${row}; ${[...new Set(features)].sort().join(', ')}`,
    text: `class __T${base === '' ? '' : ` extends ${base}`} { ${body} }`,
  };
}

const RUN_SPEC = `import { appendFileSync, readFileSync } from 'node:fs';
const { out, files } = JSON.parse(readFileSync(import.meta.dirname + '/list.json', 'utf8'));
test('run every case', async () => {
  for (const f of files) {
    const g = globalThis as any;
    g.__phase = 0; g.__ran = 0;
    let r: any = { f };
    try { await import(f); r = { ...r, load: 'ok', phase: g.__phase, ran: g.__ran }; }
    catch (e) { r = { ...r, load: 'throw', phase: g.__phase, ran: g.__ran, err: String((e as Error)?.message ?? e).slice(0, 160) }; }
    appendFileSync(out, JSON.stringify(r) + '\\n');
  }
}, 900_000);
`;

type DfCase = {
  file: string;
  row: string;
  expr: string;
  verdict: Verdict;
  parsed: boolean;
};

function defineFieldsOracle(
  count: number,
  seed: number,
  forms: { classTotal: typeof classTotal },
) {
  const r = rng(seed);
  const dir = scratch('define', `${ALL ? 'all' : 'sample'}-${seed}`);
  put(`${dir}/h.mjs`, HELPER);
  put(`${dir}/lib.mjs`, LIB_TEXT);
  put(
    `${dir}/tsconfig.json`,
    '{ "compilerOptions": { "target": "es2022", "useDefineForClassFields": false, "strict": true } }\n',
  );
  put(
    `${dir}/vitest.config.mjs`,
    `export default { root: ${JSON.stringify(dir)}, cacheDir: ${JSON.stringify(`${dir}/cache`)}, test: { globals: true, environment: 'node', include: ['run.spec.ts'], testTimeout: 900000 } };\n`,
  );
  put(`${dir}/run.spec.ts`, RUN_SPEC);
  const o = { ...O, defineFields: false };
  const cases: DfCase[] = [];
  for (let i = 0; cases.length < count; i++) {
    const pinned = DF_PINNED[i];
    const g =
      pinned === undefined ? dfClass(r) : { row: 'pinned', text: pinned };
    const text = module(r, g.text, 'random', DF_DECLS);
    const file = put(`${dir}/case-${cases.length}.ts`, text);
    const parsed = parse(file, text);
    if (parsed === undefined) {
      cases.push({
        file,
        row: g.row,
        expr: g.text,
        verdict: false,
        parsed: false,
      });
      continue;
    }
    const program = parsed.program as unknown as {
      body: Array<Record<string, unknown>>;
    };
    const index = program.body.findIndex(
      (st) =>
        st['type'] === 'ClassDeclaration' &&
        (st['id'] as { name: string }).name === '__T',
    );
    cases.push({
      file,
      row: g.row,
      expr: g.text,
      verdict: forms.classTotal(
        program.body[index] as object,
        scope(parsed),
        index,
        o,
      ),
      parsed: true,
    });
  }
  const out = `${dir}/out-${Date.now()}.jsonl`;
  put(
    `${dir}/list.json`,
    JSON.stringify({
      out,
      files: cases.filter((c) => c.parsed).map((c) => c.file),
    }),
  );
  const res = run(
    VITEST,
    ['run', '--root', dir, '--config', `${dir}/vitest.config.mjs`],
    dir,
    900_000,
  );
  const results = new Map<string, Outcome>();
  try {
    for (const line of read(out).split('\n'))
      if (line.startsWith('{')) {
        const x = JSON.parse(line) as Outcome;
        results.set(x.f, x);
      }
  } catch {
    throw new Error(
      `the pipeline run gave no results: ${res.status}\n${res.err.slice(0, 1500)}\n${res.out.slice(0, 1500)}`,
    );
  }
  const tally = {
    generated: cases.length,
    unparsed: 0,
    accepted: 0,
    refused: 0,
    refusedSafe: 0,
  };
  const findings: string[] = [];
  const rows: Record<
    string,
    {
      generated: number;
      accepted: number;
      refused: number;
      refusedSafe: number;
    }
  > = {};
  for (const c of cases) {
    if (!c.parsed) {
      tally.unparsed++;
      continue;
    }
    const o2 = results.get(c.file);
    const safe =
      o2 !== undefined && o2.load === 'ok' && o2.phase === 2 && o2.ran === 0;
    const row = (rows[c.row.split(';')[0] as string] ??= {
      generated: 0,
      accepted: 0,
      refused: 0,
      refusedSafe: 0,
    });
    row.generated++;
    if (accepted(c.verdict)) {
      tally.accepted++;
      row.accepted++;
      if (!safe)
        findings.push(
          `classTotal(defineFields: false) accepted ${JSON.stringify(c.verdict)} but the pipeline on node ${o2 === undefined ? 'gave no result' : o2.load === 'throw' ? `threw "${o2.err}"` : `ran hostile code ${o2.ran} times`}: ${c.expr}\n  module ${c.file}`,
        );
    } else {
      tally.refused++;
      row.refused++;
      if (safe) {
        tally.refusedSafe++;
        row.refusedSafe++;
      }
    }
  }
  put(`${dir}/report.json`, JSON.stringify({ tally, rows, findings }, null, 2));
  return { tally, rows, findings, results: results.size };
}

describe('classTotal with defineFields false, against the installed pipeline (useDefineForClassFields false) on node', () => {
  it(
    `${ALL ? 'all' : 'a sample of'} generated classes: what is accepted loads and runs no hostile code`,
    () => {
      const r = defineFieldsOracle(ALL ? 3_000 : 150, SEED + 2, { classTotal });
      expect(r.results).toBe(r.tally.generated - r.tally.unparsed);
      expect(r.findings).toEqual([]);
      expect(r.tally.accepted).toBeGreaterThan(0);
    },
    ALL ? 900_000 : 120_000,
  );
});
