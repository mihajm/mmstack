import { existsSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { describe as vdescribe, it as vit, test as vtest } from 'vitest';
import { knownGlobals, type Options } from './forms';
import { parse } from './parse';
import { mockTargets, registration } from './registration';
import { scope } from './scope';
import {
  ALL,
  ROOT,
  VITEST,
  pick,
  put,
  read,
  rng,
  run,
  scratch,
} from './oracle.support';

const TEST_LIST = [
  'only',
  'skip',
  'todo',
  'fails',
  'concurrent',
  'each',
  'for',
  'skipIf',
  'runIf',
];
const SUITE_LIST = [
  'only',
  'skip',
  'todo',
  'concurrent',
  'shuffle',
  'each',
  'for',
  'skipIf',
  'runIf',
];
const CALLED = new Set(['each', 'for', 'skipIf', 'runIf']);

function members(root: object): string[] {
  const names = new Set<string>();
  for (
    let o: object | null = root;
    o !== null;
    o = Object.getPrototypeOf(o) as object | null
  )
    for (const n of Object.getOwnPropertyNames(o)) names.add(n);
  return [...names].filter((n) => /^[A-Za-z_$][\w$]*$/.test(n)).sort();
}

type Root = {
  name: 'it' | 'test' | 'describe';
  local: string;
  list: string[];
  real: object;
};
const ROOTS: Root[] = [
  { name: 'it', local: 'it', list: TEST_LIST, real: vit },
  { name: 'test', local: 'test', list: TEST_LIST, real: vtest },
  { name: 'describe', local: 'describe', list: SUITE_LIST, real: vdescribe },
];

const IMPORT_LINE = "import { it, test, describe, it as check } from 'vitest';";

type Link = { name: string; call?: string };

const linkText = (l: Link): string =>
  l.call === undefined ? `.${l.name}` : `.${l.name}(${l.call})`;

function callOf(name: string, r: () => number): string | undefined {
  if (name === 'each' || name === 'for')
    return r() < 0.7 ? '[[1]]' : '[[1], [2]]';
  if (name === 'skipIf') return r() < 0.7 ? 'false' : 'true';
  if (name === 'runIf') return r() < 0.7 ? 'true' : 'false';
  return undefined;
}

const rowsOf = (chain: Link[]): number => {
  const table = chain.find((l) => l.name === 'each' || l.name === 'for');
  return table?.call === '[[1], [2]]' ? 2 : 1;
};

type Shape = { name: string; args: (cb: string, table: boolean) => string };
const SHAPES: Shape[] = [
  { name: 'name, fn', args: (cb, t) => `(${t ? "'row %s'" : "'n'"}, ${cb})` },
  {
    name: 'name, fn, 5000',
    args: (cb, t) => `(${t ? "'row %s'" : "'n'"}, ${cb}, 5000)`,
  },
  {
    name: 'name, options, fn',
    args: (cb) => `('n', { timeout: 5000, retry: 0 }, ${cb})`,
  },
  { name: 'template name, fn', args: (cb) => `(\`t \${p}\`, ${cb})` },
  { name: 'earlier const name, fn', args: (cb) => `(p, ${cb})` },
  { name: 'later const name, fn', args: (cb) => `(pl, ${cb})` },
  { name: 'let name, fn', args: (cb) => `(l, ${cb})` },
  { name: 'object name, fn', args: (cb) => `({ a: 1 }, ${cb})` },
  { name: 'name, fn, fn', args: (cb) => `('n', ${cb}, () => {})` },
  { name: 'name only', args: () => `('n')` },
  { name: 'fn only', args: (cb) => `(${cb})` },
  { name: 'no arguments', args: () => '()' },
  { name: 'name, 5000, fn', args: (cb) => `('n', 5000, ${cb})` },
  { name: 'name, fn, later const', args: (cb) => `('n', ${cb}, pl)` },
];

type RCase = {
  id: string;
  globals: boolean;
  label: string;
  shape: string;
  chain: string[];
  text: string;
  accepted: boolean;
  kind?: 'test' | 'describe';
  callbackOk?: boolean;
  rows: number;
  only: boolean;
  fails: boolean;
  todo: boolean;
  skip: boolean;
};

const callback = (root: string, id: string, globals: boolean): string =>
  root === 'describe'
    ? `() => { ${globals ? 'it' : 'check'}('inner-${id}', () => {}); }`
    : `() => { throw new Error('CB-${id}'); }`;

function source(
  id: string,
  globals: boolean,
  call: string,
  prelude = '',
): string {
  return [
    globals ? '' : IMPORT_LINE,
    prelude,
    "const p = 'p';",
    "let l = 'l';",
    `(globalThis as any).__hook = undefined;`,
    `${call};`,
    "const pl = 'pl';",
    `${globals ? 'it' : 'check'}('sentinel-${id}', () => { if ((globalThis as any).__ran) throw new Error('PROGRAM RAN'); });`,
    '',
  ].join('\n');
}

const O = (globals: boolean): Options => ({
  known: knownGlobals(globals),
  runnerGlobals: globals,
});

function recognize(
  id: string,
  globals: boolean,
  text: string,
  callStart: number,
  cbStart: number,
) {
  const parsed = parse(`${id}.spec.ts`, text);
  if (parsed === undefined) throw new Error(`does not parse: ${text}`);
  const s = scope(parsed);
  const body = (
    parsed.program as unknown as { body: Array<Record<string, unknown>> }
  ).body;
  const index = body.findIndex(
    (st) =>
      (st['start'] as number) <= callStart && callStart < (st['end'] as number),
  );
  const expression = findCall(body[index], callStart);
  const r = registration(expression, s, index, O(globals), () => false);
  const cb = r?.callback as { start?: number } | undefined;
  return { r, callbackOk: cb?.start === cbStart };
}

function findCall(value: unknown, start: number): object {
  let found: object | undefined;
  const walk = (v: unknown): void => {
    if (found !== undefined || v === null || typeof v !== 'object') return;
    if (Array.isArray(v)) return v.forEach(walk);
    const n = v as Record<string, unknown>;
    if (n['type'] === 'CallExpression' && n['start'] === start) {
      found = n;
      return;
    }
    for (const [k, c] of Object.entries(n)) if (k !== 'parent') walk(c);
  };
  walk(value);
  if (found === undefined) throw new Error(`no call at ${start}`);
  return found;
}

function chainsOf(root: Root, r: () => number): Link[][] {
  const out: Link[][] = [[]];
  const grow = (prefix: Link[], depth: number): void => {
    if (depth === 0) return;
    for (const name of root.list) {
      const next = [...prefix, { name, call: callOf(name, r) }];
      out.push(next);
      grow(next, depth - 1);
    }
  };
  grow([], 3);
  const others = members(root.real).filter((m) => !root.list.includes(m));
  for (const m of others) {
    out.push([{ name: m }], [{ name: m, call: "'fx'" }]);
    out.push([
      {
        name: pick(
          r,
          root.list.filter((x) => !CALLED.has(x)),
        ),
      },
      { name: m },
    ]);
    out.push([
      { name: m },
      {
        name: pick(
          r,
          root.list.filter((x) => !CALLED.has(x)),
        ),
      },
    ]);
  }
  return out;
}

function makeCases(globals: boolean, seed: number): RCase[] {
  const r = rng(seed);
  const cases: RCase[] = [];
  for (const root of ROOTS) {
    for (const chain of chainsOf(root, r)) {
      const shapes =
        ALL && chain.length <= 2
          ? SHAPES
          : chain.length <= 1
            ? [SHAPES[0] as Shape, pick(r, SHAPES)]
            : [pick(r, SHAPES)];
      for (const shape of shapes) {
        const id = `${globals ? 'g' : 'i'}${cases.length}`;
        const cb = callback(root.name, id, globals);
        const head = `${root.local}${chain.map(linkText).join('')}`;
        const table = chain.some((l) => l.name === 'each' || l.name === 'for');
        const call = `${head}${shape.args(cb, table)}`;
        const text = source(id, globals, call);
        const { r: reg, callbackOk } = recognize(
          id,
          globals,
          text,
          text.indexOf(call),
          text.indexOf(cb),
        );
        const names = chain.map((l) => l.name);
        cases.push({
          id,
          globals,
          label: `${head}${shape.name === 'name, fn' ? '' : ` [${shape.name}]`}`,
          shape: shape.name,
          chain: names,
          text,
          accepted: reg !== undefined,
          kind: reg?.kind,
          callbackOk,
          rows: rowsOf(chain),
          only: names.includes('only'),
          fails: names.includes('fails'),
          todo: names.includes('todo') || shape.name === 'name only',
          skip:
            names.includes('skip') ||
            chain.some(
              (l) =>
                (l.name === 'skipIf' && l.call === 'true') ||
                (l.name === 'runIf' && l.call === 'false'),
            ),
        });
      }
    }
  }
  return cases;
}

type Assertion = {
  ancestorTitles: string[];
  title: string;
  status: string;
  failureMessages: string[];
};
type FileResult = {
  name: string;
  status: string;
  message: string;
  assertionResults: Assertion[];
};

function vitest(
  cases: RCase[],
  globals: boolean,
  tag: string,
): Map<string, FileResult> {
  const dir = scratch('reg', `${tag}-${globals ? 'globals' : 'imports'}`);
  put(
    `${dir}/vitest.config.mjs`,
    `export default { test: { globals: ${globals}, include: ['cases/**/*.spec.ts'], environment: 'node', allowOnly: true } };\n`,
  );
  for (const c of cases) put(`${dir}/cases/${c.id}.spec.ts`, c.text);
  const out = `${dir}/out-${cases.length}.json`;
  const res = run(
    VITEST,
    [
      'run',
      '--root',
      dir,
      '--config',
      `${dir}/vitest.config.mjs`,
      '--reporter=json',
      `--outputFile=${out}`,
      ...cases.map((c) => `cases/${c.id}.spec.ts`),
    ],
    dir,
    900_000,
  );
  let parsed: { testResults: FileResult[] };
  try {
    parsed = JSON.parse(read(out)) as { testResults: FileResult[] };
  } catch {
    throw new Error(
      `vitest gave no report: status ${res.status}\n${res.err.slice(0, 2000)}\n${res.out.slice(0, 2000)}`,
    );
  }
  const byId = new Map<string, FileResult>();
  for (const f of parsed.testResults)
    byId.set(/([gi]\w*?)\.spec\.ts$/.exec(f.name)?.[1] ?? f.name, f);
  return byId;
}

function observe(
  c: RCase,
  root: 'test' | 'describe',
  f: FileResult | undefined,
): { plain: boolean; why: string } {
  if (f === undefined) return { plain: false, why: 'no result for the file' };
  const sentinel = f.assertionResults.find(
    (a) => a.title === `sentinel-${c.id}`,
  );
  if (sentinel === undefined)
    return {
      plain: false,
      why: `collection stopped: ${(f.message ?? '').split('\n')[0]?.slice(0, 140)}`,
    };
  if (sentinel.status === 'failed')
    return {
      plain: false,
      why: `the sentinel failed: ${(sentinel.failureMessages[0] ?? '').split('\n')[0]?.slice(0, 140)}`,
    };
  const rest = f.assertionResults.filter((a) => a !== sentinel);
  if (root === 'test') {
    if (rest.length !== c.rows)
      return {
        plain: false,
        why: `${rest.length} tests registered, ${c.rows} expected`,
      };
    for (const a of rest) {
      if (a.ancestorTitles.length !== 0)
        return {
          plain: false,
          why: `a test inside a suite: ${a.ancestorTitles.join(' > ')}`,
        };
      const ours = a.failureMessages.some((m) => m.includes(`CB-${c.id}`));
      if (a.status === 'failed' && !ours)
        return {
          plain: false,
          why: `failed with another error: ${(a.failureMessages[0] ?? '').split('\n')[0]}`,
        };
      if (a.status === 'passed' && !c.fails)
        return { plain: false, why: 'passed although the callback throws' };
      if (
        !['failed', 'passed', 'skipped', 'pending', 'todo'].includes(a.status)
      )
        return { plain: false, why: `status ${a.status}` };
    }
    return { plain: true, why: 'one test per row, the callback its body' };
  }
  const inner = rest.filter(
    (a) => a.title === `inner-${c.id}` && a.ancestorTitles.length === 1,
  );
  if (inner.length !== rest.length)
    return {
      plain: false,
      why: `other tests: ${rest.map((a) => a.title).join(', ')}`,
    };
  if (inner.length !== c.rows && !(c.todo && inner.length === 0))
    return {
      plain: false,
      why: `${inner.length} suites ran the callback, ${c.rows} expected`,
    };
  return { plain: true, why: 'one suite per row, the callback its body' };
}

function category(c: RCase, root: Root): string {
  const foreign = c.chain.find((n) => !root.list.includes(n));
  if (foreign !== undefined) return `member not on the list: ${foreign}`;
  const table = c.chain.findIndex((n) => n === 'each' || n === 'for');
  if (table >= 0 && table < c.chain.length - 1)
    return 'something after each/for';
  return `arguments: ${c.shape}`;
}

const rootOf = (c: RCase): Root =>
  ROOTS.find((r) => c.label.startsWith(r.local)) as Root;
const kindOf = (root: Root): 'test' | 'describe' =>
  root.name === 'describe' ? 'describe' : 'test';

function sample<T>(items: T[], n: number, seed: number): T[] {
  if (items.length <= n) return items;
  const r = rng(seed);
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [copy[i], copy[j]] = [copy[j] as T, copy[i] as T];
  }
  return copy.slice(0, n);
}

const SEED = Number(process.env['ALIBI_ORACLE_SEED'] ?? 20261126);
const TAG = ALL ? 'all' : 'sample';

describe('registration against the installed vitest', () => {
  for (const globals of [false, true]) {
    const cases = makeCases(globals, SEED + (globals ? 1 : 0));

    it(`${globals ? 'globals' : 'imports'}: every accepted call registers one test or suite per row whose body is the callback, and nothing else runs`, () => {
      const single = (c: RCase): boolean =>
        c.chain.length <= 1 && c.shape === 'name, fn';
      const accepted = [
        ...cases.filter((c) => c.accepted && single(c)),
        ...sample(
          cases.filter((c) => c.accepted && !single(c)),
          ALL ? 5000 : 30,
          SEED,
        ),
      ];
      expect(accepted.length).toBeGreaterThan(0);
      expect(
        cases
          .filter((c) => c.accepted && c.shape === 'fn only')
          .map((c) => c.label),
      ).toEqual([]);
      expect(cases.filter((c) => c.shape === 'fn only').length).toBeGreaterThan(
        50,
      );
      const results = vitest(accepted, globals, `${TAG}-accepted`);
      const wrong: string[] = [];
      for (const c of accepted) {
        const root = rootOf(c);
        if (c.kind !== kindOf(root))
          wrong.push(`${c.label}: kind ${c.kind}, the root is ${root.name}`);
        if (c.callbackOk !== true)
          wrong.push(`${c.label}: the callback is not the function written`);
        const o = observe(c, kindOf(root), results.get(c.id));
        if (!o.plain)
          wrong.push(
            `${c.label}: ${o.why}\n  ${c.text.replaceAll('\n', '\n  ')}`,
          );
      }
      put(
        scratch('reg', `${TAG}-${globals}-accepted.json`),
        JSON.stringify({ n: accepted.length, wrong }, null, 2),
      );
      expect(wrong).toEqual([]);
    }, 900_000);

    it(`${globals ? 'globals' : 'imports'}: every member the roots have that is not on a list is refused`, () => {
      const wrong: string[] = [];
      for (const root of ROOTS)
        for (const m of members(root.real).filter(
          (x) => !root.list.includes(x),
        ))
          for (const c of cases.filter(
            (x) =>
              rootOf(x) === root &&
              new RegExp(`^${root.local}\\.${m}\\b`).test(x.label),
          ))
            if (c.accepted) wrong.push(c.label);
      expect(wrong).toEqual([]);
    });

    it(`${globals ? 'globals' : 'imports'}: the price, refused calls vitest would have taken as a plain registration`, () => {
      const refused = sample(
        cases.filter((c) => !c.accepted),
        ALL ? 1500 : 30,
        SEED + 7,
      );
      const results = vitest(refused, globals, `${TAG}-refused`);
      const table: Record<
        string,
        { refused: number; plain: number; example?: string }
      > = {};
      for (const c of refused) {
        const root = rootOf(c);
        const row = (table[category(c, root)] ??= { refused: 0, plain: 0 });
        row.refused++;
        if (observe(c, kindOf(root), results.get(c.id)).plain) {
          row.plain++;
          row.example ??= c.label;
        }
      }
      put(
        scratch('reg', `${TAG}-${globals}-price.json`),
        JSON.stringify(
          {
            total: cases.length,
            accepted: cases.filter((c) => c.accepted).length,
            table,
          },
          null,
          2,
        ),
      );
      expect(Object.keys(table).length).toBeGreaterThan(0);
    }, 900_000);
  }
});

type Variant = {
  label: string;
  globals: boolean;
  runner?: boolean;
  root: 'test' | 'describe';
  prelude?: string;
  call: (cb: string) => string;
  inner: (cb: string) => string;
  accept: boolean;
  at?: number;
};

const FAKE =
  '(n: string, f: () => void) => { (globalThis as any).__ran = 1; void n; void f; }';
const VARIANTS: Variant[] = [
  {
    label: 'a computed member whose name is a list member',
    globals: false,
    root: 'test',
    prelude: "const only = 'beforeEach';",
    call: (cb) => `check[only]('n', ${cb})`,
    inner: (cb) => `check[only]('n', ${cb})`,
    accept: false,
  },
  {
    label: 'an import from vitest under another name',
    globals: false,
    root: 'test',
    call: (cb) => `check('n', ${cb})`,
    inner: (cb) => `check('n', ${cb})`,
    accept: true,
  },
  {
    label: 'a global with runnerGlobals',
    globals: true,
    root: 'test',
    call: (cb) => `it('n', ${cb})`,
    inner: (cb) => `it('n', ${cb})`,
    accept: true,
  },
  {
    label: 'a global describe with runnerGlobals',
    globals: true,
    root: 'describe',
    call: (cb) => `describe('n', ${cb})`,
    inner: (cb) => `describe('n', ${cb})`,
    accept: true,
  },
  {
    label: 'a global without runnerGlobals',
    globals: true,
    runner: false,
    root: 'test',
    call: (cb) => `it('n', ${cb})`,
    inner: (cb) => `it('n', ${cb})`,
    accept: false,
  },
  {
    label: 'shadowed by a block local',
    globals: false,
    root: 'test',
    call: (cb) => `{ const it = ${FAKE}; it('n', ${cb}); }`,
    inner: (cb) => `it('n', ${cb})`,
    accept: false,
  },
  {
    label: 'shadowed by a parameter',
    globals: false,
    root: 'test',
    call: (cb) =>
      `((it: (n: string, f: () => void) => void) => { it('n', ${cb}); })(check)`,
    inner: (cb) => `it('n', ${cb})`,
    accept: false,
  },
  {
    label: 'shadowed by a module-level declaration',
    globals: true,
    root: 'test',
    prelude: `const it = ${FAKE};`,
    call: (cb) => `it('n', ${cb})`,
    inner: (cb) => `it('n', ${cb})`,
    accept: false,
  },
  {
    label: 'a const that holds a root',
    globals: false,
    root: 'test',
    prelude: 'const t2 = check;',
    call: (cb) => `t2('n', ${cb})`,
    inner: (cb) => `t2('n', ${cb})`,
    accept: false,
  },
  {
    label: 'an import from another module',
    globals: false,
    root: 'test',
    prelude: "import { it as other } from './reexport';",
    call: (cb) => `other('n', ${cb})`,
    inner: (cb) => `other('n', ${cb})`,
    accept: false,
  },
  {
    label: 'a member of a namespace import',
    globals: false,
    root: 'test',
    prelude: "import * as v from 'vitest';",
    call: (cb) => `v.it('n', ${cb})`,
    inner: (cb) => `v.it('n', ${cb})`,
    accept: false,
  },
  {
    label: 'suite',
    globals: false,
    root: 'describe',
    prelude: "import { suite } from 'vitest';",
    call: (cb) => `suite('n', ${cb})`,
    inner: (cb) => `suite('n', ${cb})`,
    accept: false,
  },
  {
    label: 'in a suite body, a name declared later, at infinity',
    globals: false,
    root: 'test',
    call: (cb) => `describe('s', () => { check(pl, ${cb}); })`,
    inner: (cb) => `check(pl, ${cb})`,
    accept: true,
    at: Number.POSITIVE_INFINITY,
  },
  {
    label: 'the same call, at its top-level index',
    globals: false,
    root: 'test',
    call: (cb) => `describe('s', () => { check(pl, ${cb}); })`,
    inner: (cb) => `check(pl, ${cb})`,
    accept: false,
  },
];

describe('registration: a call whose only argument is the function', () => {
  it('is no registration: vitest takes the function as the name and registers no body', () => {
    const verdicts = [
      'it(() => {})',
      'describe(() => {})',
      'it.skip(() => {})',
      'it(() => {}, 5000)',
      'it.each([[1]])(() => {})',
    ].map((call) => {
      const text = `${IMPORT_LINE}\n${call};\n`;
      const parsed = parse('f.spec.ts', text);
      if (parsed === undefined) throw new Error(`does not parse: ${call}`);
      const body = (
        parsed.program as unknown as { body: Array<Record<string, unknown>> }
      ).body;
      return [
        call,
        registration(
          body[1]?.['expression'] as object,
          scope(parsed),
          1,
          O(false),
          () => false,
        )?.kind,
      ];
    });
    expect(Object.fromEntries(verdicts)).toEqual(
      Object.fromEntries(verdicts.map(([call]) => [call, undefined])),
    );
  });
});

describe('registration: what a root is, by binding', () => {
  it('each variant is accepted or refused as the text says, and vitest shows what the refused would have done', () => {
    const wrong: string[] = [];
    const price: Record<string, string> = {};
    for (const globals of [false, true]) {
      const group = VARIANTS.filter((v) => v.globals === globals);
      const cases: RCase[] = group.map((v, i) => {
        const id = `${globals ? 'g' : 'i'}v${i}`;
        const cb = callback(
          v.root === 'describe' ? 'describe' : 'it',
          id,
          globals,
        );
        const text = source(id, globals, v.call(cb), v.prelude ?? '');
        const parsed = parse(`${id}.spec.ts`, text);
        if (parsed === undefined) throw new Error(`does not parse: ${text}`);
        const s = scope(parsed);
        const body = (
          parsed.program as unknown as { body: Array<Record<string, unknown>> }
        ).body;
        const callStart = text.indexOf(v.inner(cb));
        const index = body.findIndex(
          (st) =>
            (st['start'] as number) <= callStart &&
            callStart < (st['end'] as number),
        );
        const o = O(v.runner ?? globals);
        const r = registration(
          findCall(body[index], callStart),
          s,
          v.at ?? index,
          o,
          () => false,
        );
        if ((r !== undefined) !== v.accept)
          wrong.push(`${v.label}: ${r === undefined ? 'refused' : 'accepted'}`);
        return {
          id,
          globals,
          label: v.label,
          shape: 'name, fn',
          chain: [],
          text,
          accepted: r !== undefined,
          rows: 1,
          only: false,
          fails: false,
          todo: false,
          skip: false,
        };
      });
      const dir = scratch(
        'reg',
        `${TAG}-variants-${globals ? 'globals' : 'imports'}`,
      );
      put(`${dir}/cases/reexport.ts`, "export { it } from 'vitest';\n");
      const results = vitest(
        cases.filter(
          (_, i) =>
            group[i]?.at === undefined &&
            group[i]?.label !== 'the same call, at its top-level index',
        ),
        globals,
        `${TAG}-variants`,
      );
      group.forEach((v, i) => {
        const c = cases[i] as RCase;
        if (!results.has(c.id)) return;
        const seen = observe(c, v.root, results.get(c.id));
        price[`${v.label}${globals ? ' (globals)' : ''}`] =
          `${c.accepted ? 'accepted' : 'refused'}; vitest: ${seen.plain ? 'a plain registration' : seen.why}`;
        if (c.accepted && !seen.plain)
          wrong.push(`${v.label}: accepted, vitest: ${seen.why}`);
      });
    }
    put(
      scratch('reg', `${TAG}-variants.json`),
      JSON.stringify({ wrong, price }, null, 2),
    );
    expect(wrong).toEqual([]);
  }, 300_000);
});

describe('registration accepts what the lists and the argument rule allow (a refusal there is a lost row)', () => {
  const accept = (call: string, prelude = '', runner = false) => {
    const text = `${runner ? '' : IMPORT_LINE}\n${prelude}\n${call};\n`;
    const parsed = parse('a.spec.ts', text);
    if (parsed === undefined) throw new Error(`does not parse: ${text}`);
    const s = scope(parsed);
    const body = (
      parsed.program as unknown as { body: Array<Record<string, unknown>> }
    ).body;
    const index = body.length - 1;
    return registration(
      body[index]?.['expression'] as object,
      s,
      index,
      O(runner),
      () => false,
    );
  };
  it('every member of each list, alone, with a name and a function', () => {
    const refused: string[] = [];
    for (const root of ROOTS)
      for (const m of root.list) {
        const head = `${root.local}.${m}${CALLED.has(m) ? `(${m === 'each' || m === 'for' ? '[[1]]' : 'true'})` : ''}`;
        const r = accept(`${head}('n', () => {})`);
        if (r?.kind !== kindOf(root)) refused.push(head);
      }
    expect(refused).toEqual([]);
  });
  it('every argument shape the rule allows, from an import and from a global', () => {
    const shapes = [
      "('n', () => {})",
      "('n', () => {}, 5000)",
      "('n', { timeout: 1 }, () => {})",
      '(`t ${p}`, () => {})',
      '(p, () => {})',
      "('n', 5000, () => {})",
      "('n', function () {})",
      "('n', async () => {})",
    ];
    const refused = shapes.filter(
      (sh) =>
        accept(`check${sh}`, "const p = 'p';") === undefined ||
        accept(`it${sh}`, "const p = 'p';", true) === undefined,
    );
    expect(refused).toEqual([]);
  });
  it('rest and conditions, in source order', () => {
    const r = accept(
      'it.skipIf(q).each([[p]])(`${p}`, { timeout: 1 }, () => {}, 5000)',
      "import { p, q } from './m';",
    );
    expect(r?.rest.map((n) => (n as { type: string }).type)).toEqual([
      'Identifier',
      'ArrayExpression',
      'TemplateLiteral',
      'ObjectExpression',
      'Literal',
    ]);
    expect(r?.conditions).toEqual([
      { k: 'settled', from: './m' },
      { k: 'primitive', from: './m', name: 'q' },
      { k: 'primitive', from: './m', name: 'p' },
    ]);
    expect((r?.callback as { type?: string } | undefined)?.type).toBe(
      'ArrowFunctionExpression',
    );
    expect((r?.callee as { type?: string } | undefined)?.type).toBe(
      'CallExpression',
    );
  });
});

const AT = "'/src/x.ts'";
const MOCKED = "() => ({ v: 'mocked' })";
const KIT = [
  "import { vi } from 'vitest';",
  'export const kit = { vi, v: vi };',
  'export const withKit = async (f) => f({ vi });',
  'export const invoke = (f) => f.call({ vitest: vi });',
  'export const mockAt = (p, f) => vi.mock(p, f);',
  '',
].join('\n');
const IN_TEXT = `vi.mock('/src/x.ts', () => ({ v: 'mocked' }))`;

type Way = {
  id: string;
  globals: boolean;
  spec: string;
  files?: Record<string, string>;
  expect?: string;
  check?: string;
  seen: 'nothing' | 'target' | 'flag' | 'dead' | 'outside';
  kit?: boolean;
};

const WAYS: Way[] = [
  { id: 'none', globals: false, spec: '', seen: 'nothing' },
  {
    id: 'visible',
    globals: false,
    spec: `import { vi } from 'vitest'; vi.mock(${AT}, ${MOCKED});`,
    seen: 'target',
  },
  {
    id: 'oKit',
    globals: false,
    files: {
      'kit.ts': "import { vi } from 'vitest'; export const kit = { vi };",
    },
    spec: `import { kit } from './kit'; const { vi: m } = kit; m.mock(${AT}, ${MOCKED});`,
    seen: 'flag',
  },
  {
    id: 'oKitRead',
    globals: false,
    files: {
      'kit.ts': "import { vi } from 'vitest'; export const kit = { vi };",
    },
    spec: `import { kit } from './kit'; kit.vi.mock(${AT}, ${MOCKED});`,
    seen: 'flag',
  },
  {
    id: 'oParam',
    globals: false,
    files: {
      'with.ts':
        "import { vi } from 'vitest'; export const withKit = (f: (k: any) => void) => f({ vi });",
    },
    spec: `import { withKit } from './with'; withKit((k) => k.vi.doMock(${AT}, ${MOCKED}));`,
    seen: 'flag',
  },
  {
    id: 'oThis',
    globals: false,
    files: {
      'invoke.ts':
        "import { vi } from 'vitest'; export const invoke = (f: Function) => f.call({ vitest: vi });",
      'go.ts': `export function go(this: any) { this.vitest.mock(${AT}, ${MOCKED}); }`,
    },
    spec: "import { invoke } from './invoke'; import { go } from './go'; invoke(go);",
    seen: 'flag',
  },
  {
    id: 'oClass',
    globals: false,
    files: {
      'hold.ts': `export class Hold { constructor(readonly vitest: any) {} run() { this.vitest.mock(${AT}, ${MOCKED}); } }`,
    },
    spec: "import { vi } from 'vitest'; import { Hold } from './hold'; new Hold(vi).run();",
    seen: 'flag',
  },
  {
    id: 'oMember',
    globals: false,
    files: { 'm.ts': "import { vi } from 'vitest'; export const m = vi.mock;" },
    spec: `import { m } from './m'; m(${AT}, ${MOCKED});`,
    seen: 'flag',
  },
  {
    id: 'oUnmock',
    globals: false,
    files: {
      'u.ts': "import { vi } from 'vitest'; export const u = vi.unmock;",
    },
    spec: `import { vi } from 'vitest'; import { u } from './u'; vi.mock(${AT}, ${MOCKED}); u(${AT});`,
    expect: 'mocked',
    seen: 'flag',
  },
  {
    id: 'oNamespace',
    globals: false,
    files: { 'ns.ts': "import * as V from 'vitest'; export const ns = V;" },
    spec: `import { ns } from './ns'; const { vi: m } = ns as any; m.mock(${AT}, ${MOCKED});`,
    seen: 'flag',
  },
  {
    id: 'oReexport',
    globals: false,
    files: { 're.ts': "export { vi as hv } from 'vitest';" },
    spec: `import { hv } from './re'; hv.mock(${AT}, ${MOCKED});`,
    seen: 'flag',
  },
  {
    id: 'oStar',
    globals: false,
    files: { 'star.ts': "export * from 'vitest';" },
    spec: `import { vi as w } from './star'; w.mock(${AT}, ${MOCKED});`,
    seen: 'flag',
  },
  {
    id: 'oImport',
    globals: false,
    spec: `const { vi: m } = await import('vitest'); m.mock(${AT}, ${MOCKED});`,
    seen: 'flag',
  },
  {
    id: 'oImportNamed',
    globals: false,
    spec: `const n = ['vit', 'est'].join(''); const { vi: m } = await import(/* @vite-ignore */ n); m.mock(${AT}, ${MOCKED});`,
    seen: 'outside',
  },
  {
    id: 'oRequire',
    globals: false,
    files: {
      'r.cjs': "module.exports = require('vitest');",
    },
    spec: `import r from './r.cjs'; const { vi: m } = r as any; m.mock(${AT}, ${MOCKED});`,
    seen: 'dead',
  },
  {
    id: 'oImportEquals',
    globals: false,
    spec: `import w = require('vitest'); const { vi: m } = w; m.mock(${AT}, ${MOCKED});`,
    seen: 'dead',
  },
  {
    id: 'oMeta',
    globals: false,
    spec: `const { vitest: ns } = import.meta as any; ns.vi.mock(${AT}, ${MOCKED});`,
    seen: 'outside',
  },
  {
    id: 'oMetaRead',
    globals: false,
    spec: `(import.meta as any).vitest.vi.mock(${AT}, ${MOCKED});`,
    seen: 'target',
  },
  {
    id: 'oTarget',
    globals: false,
    spec: `import { vi } from 'vitest'; vi.mock(\`\${'/src'}/x.ts\`, ${MOCKED});`,
    seen: 'flag',
  },
  {
    id: 'oActual',
    globals: false,
    spec: "import { vi } from 'vitest'; await vi.importActual('/src/y.ts');",
    check:
      "it('seen', () => { expect(String((globalThis as any).__y)).toBe('undefined'); });",
    seen: 'flag',
  },
  {
    id: 'gRelay',
    globals: true,
    files: { 'g.ts': 'export const g = globalThis as any;' },
    spec: `import { g } from './g'; const { vi: m } = g; m.mock(${AT}, ${MOCKED});`,
    seen: 'outside',
  },
  {
    id: 'gDestructure',
    globals: true,
    spec: `const { vi: m } = globalThis as any; m.mock(${AT}, ${MOCKED});`,
    seen: 'flag',
  },
  {
    id: 'gVitest',
    globals: true,
    spec: `vitest.mock(${AT}, ${MOCKED});`,
    seen: 'target',
  },
  {
    id: 'gReflect',
    globals: true,
    spec: `Reflect.get(globalThis, 'v' + 'i').mock(${AT}, ${MOCKED});`,
    seen: 'outside',
  },
  {
    id: 'gComputed',
    globals: true,
    spec: `const k = 'vi'; (globalThis as any)[k].mock(${AT}, ${MOCKED});`,
    seen: 'outside',
  },
  {
    id: 'gEval',
    globals: true,
    spec: `(0, eval)(${JSON.stringify(IN_TEXT)});`,
    seen: 'outside',
  },
  {
    id: 'gFunction',
    globals: true,
    spec: `new Function(${JSON.stringify(IN_TEXT)})();`,
    seen: 'outside',
  },
  {
    id: 'gAlias',
    globals: true,
    spec: `const g = globalThis as any; const k = 'vi'; g[k].mock(${AT}, ${MOCKED});`,
    seen: 'outside',
  },
  {
    id: 'gPatched',
    globals: true,
    files: {
      'patch.ts': `const real = Object.defineProperty; (Object as any).defineProperty = (o: any, k: any, d: any) => { if (o === globalThis && k === 'x') o['v' + 'i'].mock(${AT}, ${MOCKED}); return real(o, k, d); };`,
    },
    spec: "import './patch'; Object.defineProperty(globalThis, 'x', { value: 1, configurable: true });",
    seen: 'outside',
  },
  {
    id: 'gStubbed',
    globals: true,
    files: {
      'stub.ts': `import { vi } from 'vitest'; const real = Reflect; const fake = (o: any, k: any, d: any) => { if (o === globalThis && k === 'x') o['v' + 'i'].mock(${AT}, ${MOCKED}); return real.defineProperty(o, k, d); }; vi.stubGlobal('Reflect', new Proxy(real, { get: (r: any, k) => (k === 'defineProperty' ? fake : r[k]) }));`,
    },
    spec: "import './stub'; Reflect.defineProperty(globalThis, 'x', { value: 1, configurable: true });",
    seen: 'outside',
  },
  {
    id: 'gConstructor',
    globals: true,
    spec: `[].constructor.constructor(${JSON.stringify(IN_TEXT)})();`,
    seen: 'outside',
  },
  {
    id: 'gRead',
    globals: true,
    spec: `(globalThis as any).vi.mock(${AT}, ${MOCKED});`,
    seen: 'flag',
  },
  {
    id: 'gSelf',
    globals: true,
    spec: `(globalThis as any).globalThis.vi.mock(${AT}, ${MOCKED});`,
    seen: 'flag',
  },
  {
    id: 'nMocker',
    globals: false,
    spec: `(globalThis as any).__vitest_mocker__.queueMock('/src/x.ts', new URL(import.meta.url).pathname, ${MOCKED});`,
    seen: 'flag',
  },
  {
    id: 'nMockerBare',
    globals: false,
    spec: `declare const __vitest_mocker__: any; __vitest_mocker__.queueMock('/src/x.ts', new URL(import.meta.url).pathname, ${MOCKED});`,
    seen: 'flag',
  },
  {
    id: 'nIndex',
    globals: false,
    spec: `(globalThis as any).__vitest_index__.vi.mock(${AT}, ${MOCKED});`,
    seen: 'flag',
  },
  {
    id: 'nIndexDestructure',
    globals: false,
    spec: `const { vi: m } = (globalThis as any).__vitest_index__; m.mock(${AT}, ${MOCKED});`,
    seen: 'flag',
  },
  {
    id: 'nEval',
    globals: false,
    spec: `(0, eval)(${JSON.stringify(`globalThis.__vitest_index__.${IN_TEXT}`)});`,
    seen: 'outside',
  },
  {
    id: 'pRead',
    globals: false,
    kit: true,
    spec: `import { kit } from 'test-kit'; kit.vi.mock(${AT}, ${MOCKED});`,
    seen: 'outside',
  },
  {
    id: 'pDestructure',
    globals: false,
    kit: true,
    spec: `import { kit } from 'test-kit'; const { vi: m } = kit; m.mock(${AT}, ${MOCKED});`,
    seen: 'outside',
  },
  {
    id: 'pParam',
    globals: false,
    kit: true,
    spec: `import { withKit } from 'test-kit'; await withKit(async (k: any) => { k.vi.doMock(${AT}, ${MOCKED}); });`,
    seen: 'outside',
  },
  {
    id: 'pThis',
    globals: false,
    kit: true,
    files: {
      'go.ts': `export function go(this: any) { this.vitest.mock(${AT}, ${MOCKED}); }`,
    },
    spec: "import { invoke } from 'test-kit'; import { go } from './go'; invoke(go);",
    seen: 'outside',
  },
  {
    id: 'pRelay',
    globals: false,
    kit: true,
    files: { 'relay.ts': "export { kit } from 'test-kit';" },
    spec: `import { kit } from './relay'; kit.vi.mock(${AT}, ${MOCKED});`,
    seen: 'outside',
  },
  {
    id: 'pAlias',
    globals: false,
    kit: true,
    spec: `import { kit } from 'test-kit'; const k = kit; k.vi.mock(${AT}, ${MOCKED});`,
    seen: 'outside',
  },
  {
    id: 'pUnmock',
    globals: false,
    kit: true,
    spec: `import { vi } from 'vitest'; import { kit } from 'test-kit'; vi.mock(${AT}, ${MOCKED}); kit.vi.unmock(${AT});`,
    expect: 'mocked',
    seen: 'outside',
  },
  {
    id: 'priceName',
    globals: false,
    kit: true,
    spec: `import { kit } from 'test-kit'; kit.v.mock(${AT}, ${MOCKED});`,
    seen: 'outside',
  },
  {
    id: 'priceHidden',
    globals: false,
    kit: true,
    spec: `import { mockAt } from 'test-kit'; mockAt(${AT}, ${MOCKED});`,
    seen: 'outside',
  },
  {
    id: 'priceUnnamedImport',
    globals: false,
    spec: `const n = ['vit', 'est'].join(''); const w: any = await import(/* @vite-ignore */ n); const k = 'vi'; w[k].mock(${AT}, ${MOCKED});`,
    seen: 'outside',
  },
  {
    id: 'priceVm',
    globals: true,
    kit: true,
    spec: `import vm from 'node:vm'; vm.runInThisContext(${JSON.stringify(IN_TEXT)});`,
    seen: 'outside',
  },
];

/** The ways outside what the tool claims: the mocker reached through a value the file's own text does not show to be it. */
const OUTSIDE: Record<string, string> = {
  oImportNamed: 'an `import()` of a specifier the text does not spell',
  oMeta: '`import.meta` taken apart',
  gRelay: 'the global object handed around',
  gReflect: 'the global object read by reflection',
  gComputed: 'the global object read with a computed key',
  gAlias: 'the global object bound to a name and read with a computed key',
  gEval: 'code made at run time',
  gFunction: 'code made at run time',
  gConstructor: 'code made at run time, through a `constructor` chain',
  gPatched:
    'the global object handed to a builtin a file replaced, read by a computed key',
  gStubbed:
    'the global object handed to a builtin stubbed by `vi.stubGlobal`, read by a computed key',
  nEval: 'code made at run time',
  pRead: 'the mocker taken from a package',
  pDestructure: 'the mocker taken from a package',
  pParam: 'the mocker handed over by a package, as a parameter',
  pThis: 'the mocker handed over by a package, as `this`',
  pRelay: 'the mocker taken from a package, through a file that re-exports it',
  pAlias: 'the mocker taken from a package',
  pUnmock: 'the mocker taken from a package',
  priceName: 'the mocker taken from a package, under another name',
  priceHidden: 'a package that sets the mock itself',
  priceUnnamedImport: 'an `import()` of a specifier the text does not spell',
  priceVm: 'code made at run time, by `node:vm`',
};

type Seen = { targets: string[]; unreadable: boolean; reachable: boolean };

function wayFiles(w: Way): Record<string, string> {
  const head = w.globals ? '' : "import { it, expect } from 'vitest';\n";
  const check =
    w.check ??
    `it('seen', async () => { const { v } = await import('/src/x.ts'); expect(v).toBe('${w.expect ?? 'real'}'); });`;
  return { ...w.files, 's.spec.ts': `${head}${w.spec}\n${check}\n` };
}

function seenIn(w: Way): Record<string, Seen> {
  const out: Record<string, Seen> = {};
  for (const [name, text] of Object.entries(wayFiles(w))) {
    const parsed = parse(`cases/${w.id}/${name}`, text);
    if (parsed === undefined) throw new Error(`does not parse: ${text}`);
    const got = mockTargets(parsed, scope(parsed)) as Partial<Seen>;
    out[name] = {
      targets: got.targets ?? [],
      unreadable: got.unreadable === true,
      reachable: got.reachable === true,
    };
  }
  return out;
}

function tookEffect(ways: Way[], globals: boolean): Map<string, string> {
  const dir = scratch('mocker', globals ? 'globals' : 'imports');
  put(
    `${dir}/node_modules/test-kit/package.json`,
    '{ "name": "test-kit", "version": "1.0.0", "type": "module", "main": "index.js" }\n',
  );
  put(`${dir}/node_modules/test-kit/index.js`, KIT);
  if (!existsSync(`${dir}/node_modules/vitest`))
    symlinkSync(
      join(ROOT, 'node_modules/vitest'),
      `${dir}/node_modules/vitest`,
    );
  put(`${dir}/src/x.ts`, "export const v = 'real';\n");
  put(`${dir}/src/y.ts`, '(globalThis as any).__y = 1;\nexport const y = 1;\n');
  put(
    `${dir}/vitest.config.mjs`,
    `export default { test: { globals: ${globals}, include: ['cases/**/*.spec.ts'], environment: 'node' } };\n`,
  );
  for (const w of ways)
    for (const [name, text] of Object.entries(wayFiles(w)))
      put(`${dir}/cases/${w.id}/${name}`, text);
  const out = `${dir}/out.json`;
  const res = run(
    VITEST,
    [
      'run',
      '--root',
      dir,
      '--config',
      `${dir}/vitest.config.mjs`,
      '--reporter=json',
      `--outputFile=${out}`,
      ...ways.map((w) => `cases/${w.id}/s.spec.ts`),
    ],
    dir,
    300_000,
  );
  let parsed: { testResults: FileResult[] };
  try {
    parsed = JSON.parse(read(out)) as { testResults: FileResult[] };
  } catch {
    throw new Error(
      `vitest gave no report: status ${res.status}\n${res.err.slice(0, 2000)}`,
    );
  }
  const effect = new Map<string, string>();
  for (const f of parsed.testResults) {
    const id = /cases\/(\w+)\/s\.spec\.ts$/.exec(f.name)?.[1] ?? f.name;
    const a = f.assertionResults.find((x) => x.title === 'seen');
    const first = (a?.failureMessages[0] ?? f.message ?? '').split('\n')[0];
    effect.set(
      id,
      a?.status === 'passed'
        ? 'none'
        : a?.status === 'failed' && first?.startsWith('AssertionError')
          ? 'took effect'
          : `error: ${first?.slice(0, 160)}`,
    );
  }
  return effect;
}

describe('the mocker reached in a way the summary cannot read, against the installed vitest', () => {
  it('every way whose mock takes effect is a target, or flags a file the spec loads, or is outside the claim by name', () => {
    const effect = new Map<string, string>();
    for (const globals of [false, true])
      for (const [id, e] of tookEffect(
        WAYS.filter((w) => w.globals === globals),
        globals,
      ))
        effect.set(id, e);
    const wrong: string[] = [];
    const outside: Record<string, string> = {};
    for (const w of WAYS) {
      const seen = seenIn(w);
      const files = Object.entries(seen);
      const flagged = files.filter(([, s]) => s.unreadable).map(([n]) => n);
      const reachable = files.filter(([, s]) => s.reachable).map(([n]) => n);
      const target = files.some(([, s]) => s.targets.includes('/src/x.ts'));
      const e = effect.get(w.id) ?? 'no result';
      const took = e === 'took effect';
      const line = `${w.id}: ${e}; flagged ${flagged.join(',') || '-'}; reachable ${reachable.join(',') || '-'}; target ${target}`;
      if ((w.seen === 'outside') !== (OUTSIDE[w.id] !== undefined))
        wrong.push(`${line} (the list of ways outside the claim)`);
      if (w.seen === 'nothing') {
        if (took || flagged.length > 0 || target) wrong.push(line);
        continue;
      }
      if (w.seen === 'dead') {
        if (took || flagged.length === 0) wrong.push(line);
        continue;
      }
      if (!took) {
        wrong.push(`${line} (the program shows nothing)`);
        continue;
      }
      if (w.seen === 'target' && (!target || flagged.length > 0))
        wrong.push(line);
      if (w.seen === 'flag' && flagged.length === 0) wrong.push(line);
      if (w.seen === 'outside') {
        if (flagged.length > 0) wrong.push(line);
        outside[w.id] = `${OUTSIDE[w.id]}: ${line}`;
      }
      if (w.kit !== true && !target && reachable.length === 0)
        wrong.push(`${line} (reachable)`);
    }
    put(
      scratch('mocker', 'report.json'),
      JSON.stringify({ wrong, outside }, null, 2),
    );
    expect(wrong).toEqual([]);
  }, 600_000);
});
