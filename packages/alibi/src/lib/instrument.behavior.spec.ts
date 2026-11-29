import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { instrument } from './instrument';
import { parse } from './parse';
import { scope } from './scope';

/**
 * Each form runs twice under the installed vitest, in a project of its own:
 * as written, and with the insertions of `instrument` made by a `pre` plugin
 * that also hands vitest the source map. The recorder's calls only log.
 */
const MODULES = resolve(import.meta.dirname, '../../../../node_modules');
const VITEST = join(MODULES, 'vitest', 'vitest.mjs');
const FILES: Record<string, string> = {};
const SNAPSHOT_COPIES = ['snap-plain', 'snap-marked'];

type Frame = { name: string; message: string; frames: string[] };
type Report = {
  modules: {
    path: string;
    errors: Frame[];
    tests: {
      name: string;
      state: string;
      location: unknown;
      errors: Frame[];
    }[];
  }[];
  unhandled: Frame[];
};
type Run = { report: Report; data: Record<string, Record<string, unknown>> };

const OUTPUTS = ['forms', 'bind', 'extra', 'dyn', 'mocked', 'suite'];

function build(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-instrument-')));
  symlinkSync(MODULES, join(root, 'node_modules'));
  const files: Record<string, string> = { ...FILES };
  const snapshot = files['snap.spec.ts'] ?? '';
  delete files['snap.spec.ts'];
  for (const copy of SNAPSHOT_COPIES) files[`${copy}/snap.spec.ts`] = snapshot;
  const table: Record<string, { original: string; code: string; map: object }> =
    {};
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
    if (!path.endsWith('.ts') || path === 'setup.ts') continue;
    // The plugin parses the file by its absolute id; the map's `sources` is that id.
    const parsed = parse(join(root, path), text);
    if (parsed === undefined) throw new Error(`a form does not parse: ${path}`);
    const names = new Set(
      [...scope(parsed).bindings]
        .filter(([, b]) => !(b.k === 'import' && b.from === 'vitest'))
        .map(([name]) => name),
    );
    const result = instrument(
      parsed,
      path,
      (name) => (names.has(name) ? `${path}#${name}` : undefined),
      { spec: path.endsWith('.spec.ts') },
    );
    if (result) table[path] = { original: text, ...result };
  }
  writeFileSync(join(root, 'instrumented.json'), JSON.stringify(table));
  return root;
}

function run(
  root: string,
  mark: boolean,
  include?: string,
  update = false,
): Run {
  const out = mkdtempSync(join(root, mark ? 'out-marked-' : 'out-plain-'));
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env))
    if (value !== undefined && !key.startsWith('VITEST') && key !== 'NODE_ENV')
      env[key] = value;
  env['ALIBI_MARK'] = mark ? '1' : '0';
  env['ALIBI_OUT'] = out;
  if (include !== undefined) env['ALIBI_INCLUDE'] = include;
  const ran = spawnSync(
    process.execPath,
    [
      VITEST,
      'run',
      '--root',
      root,
      '--config',
      'vitest.config.mjs',
      ...(update ? ['--update'] : []),
    ],
    { cwd: root, env, encoding: 'utf8', timeout: 120_000 },
  );
  const read = (name: string) => {
    try {
      return JSON.parse(readFileSync(join(out, `${name}.json`), 'utf8'));
    } catch {
      return undefined;
    }
  };
  const report = read('report') as Report | undefined;
  if (report === undefined)
    throw new Error(`vitest wrote no report:\n${ran.stdout}\n${ran.stderr}`);
  const data: Run['data'] = {};
  for (const name of OUTPUTS) data[name] = read(name);
  return { report, data };
}

const withoutMarkers = (data: Record<string, unknown> | undefined) => {
  const { markers: _, $marks: __, ...rest } = data ?? {};
  return rest;
};

const tests = (r: Run) =>
  new Map(
    r.report.modules.flatMap((m) =>
      m.tests.map((t) => [`${m.path} > ${t.name}`, t] as const),
    ),
  );

let root = '';
let plain: Run;
let marked: Run;

beforeAll(() => {
  root = build();
  plain = run(root, false);
  marked = run(root, true);
}, 240_000);
const compared = (name: string, data: Record<string, unknown> | undefined) =>
  Object.fromEntries(
    Object.entries(withoutMarkers(data)).filter(
      ([key]) => name !== 'extra' || !key.endsWith('Hand'),
    ),
  );

describe('the insertions change nothing a program can see', () => {
  it('instruments every form and leaves the plain run unmarked', () => {
    const table = JSON.parse(
      readFileSync(join(root, 'instrumented.json'), 'utf8'),
    );
    const nothingToInsert = [
      'setup.ts',
      'snap.spec.ts',
      'target.ts',
      'throws.ts',
    ];
    const forms = Object.keys(FILES).filter(
      (p) => p.endsWith('.ts') && !nothingToInsert.includes(p),
    );
    expect(
      Object.keys(table)
        .filter((p) => !p.startsWith('snap-'))
        .sort(),
    ).toEqual(forms.sort());
    for (const name of OUTPUTS) {
      expect(plain.data[name], name).toBeDefined();
      expect(plain.data[name]?.['markers'], name).toBe(0);
      expect(marked.data[name]?.['markers'], name).toBeGreaterThan(0);
    }
  });

  it.each(OUTPUTS)(
    '%s: every value, error, side effect, name and length is the same',
    (name) => {
      const before = compared(name, plain.data[name]);
      const after = compared(name, marked.data[name]);
      expect(Object.keys(after)).toEqual(Object.keys(before));
      const differ = Object.keys(before).filter(
        (key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]),
      );
      expect(differ).toEqual([]);
    },
  );

  it('every test ends the same way, with the same errors at the same positions', () => {
    const before = tests(plain);
    const after = tests(marked);
    const differ = [...before.keys()].filter(
      (key) =>
        JSON.stringify(after.get(key)) !== JSON.stringify(before.get(key)),
    );
    expect(differ).toEqual([]);
    expect(marked.report.unhandled).toEqual(plain.report.unhandled);
    const moduleErrors = (r: Run) =>
      r.report.modules.map((m) => [m.path, m.errors]);
    expect(moduleErrors(marked)).toEqual(moduleErrors(plain));
  });
});

describe('each exception of the function markers is needed', () => {
  const extra = () => plain.data['extra'] ?? {};
  const differs = (a: string, b: string) =>
    expect(JSON.stringify(extra()[a])).not.toBe(JSON.stringify(extra()[b]));

  it('a default that is an anonymous function or class keeps its name only unwrapped', () => {
    expect(extra()['anonDefault']).toEqual({ ret: 'cb', ev: [] });
    expect(extra()['anonDefaultHand']).toEqual({ ret: '', ev: [] });
    differs('anonClassDefault', 'anonClassDefaultHand');
  });

  it('a default whose target is a pattern keeps the error message only unwrapped', () => {
    differs('patternNull', 'patternNullHand');
  });

  it('a marker in the destructured parameter of a test fails it with FixtureParseError', () => {
    const hand = tests(plain).get(
      'fix.spec.ts > read-as-text hand: a marker in the destructured parameter',
    );
    expect(hand?.state).toBe('failed');
    expect(hand?.errors[0]?.name).toBe('FixtureParseError');
    for (const [key, t] of tests(marked))
      if (key.startsWith('fix.spec.ts') && !key.includes('hand'))
        expect(t.state, key).toBe('passed');
  });

  it('a call of a name that is no function keeps its message; a wrapper around the name would change it', () => {
    expect(extra()['callNonFn']).toEqual({
      thrown: 'TypeError: xs is not a function',
      ev: [],
    });
    expect(marked.data['extra']?.['callNonFn']).toEqual(extra()['callNonFn']);
    differs('callNonFn', 'callNonFnHand');
  });
});

describe('marks fire where the rules put them', () => {
  const extra = () => plain.data['extra'] ?? {};
  const extraMarks = () =>
    Object.fromEntries(
      Object.entries(
        (marked.data['extra']?.['$marks'] ?? {}) as Record<string, string[]>,
      ).map(([k, log]) => [k, log.filter((l) => l.startsWith('a extra.ts#'))]),
    );
  const a = (key: string, bits: number) => `a ${key} ${bits}`;

  it('a suite-body binding: written in beforeEach, read, written through, read then written, in run order', () => {
    const k = `suite.spec.ts:${(FILES['suite.spec.ts'] ?? '').indexOf('fixture')}`;
    const log = (marked.data['suite']?.['$marks'] ?? []) as string[];
    expect(log.filter((l) => l.includes('suite.spec.ts:'))).toEqual([
      a(k, 2),
      a(k, 1),
      a(k, 2),
      a(k, 4),
      a(k, 1),
      a(k, 2),
      a(k, 1),
      a(k, 2),
      a(k, 1),
    ]);
    expect(log.filter((l) => l === 'a suite.spec.ts#make 1').length).toBe(4);
    expect(plain.data['suite']?.['$marks']).toEqual([]);
  });

  it('a statement not in a list, an arrow expression body, an instance field, an anonymous class where no mark can stand, a read and a write of one binding', () => {
    expect(extraMarks()['notInList']).toEqual([
      a('extra.ts#xs', 1),
      a('extra.ts#xl', 3),
      a('extra.ts#xl', 1),
    ]);
    expect(extraMarks()['arrowRead']).toEqual([
      a('extra.ts#arrowRead', 1),
      a('extra.ts#xobj', 1),
    ]);
    expect(extraMarks()['fields']).toEqual([
      a('extra.ts#Fields', 1),
      a('extra.ts#xobj', 1),
      a('extra.ts#Fields', 1),
      a('extra.ts#xs', 1),
    ]);
    expect(extraMarks()['anonymousClassField']).toEqual([
      a('extra.ts#Fields2', 1),
      a('extra.ts#xs', 1),
    ]);
    expect(extraMarks()['classDefault']).toEqual([
      a('extra.ts#classDefault', 1),
      a('extra.ts#xs', 1),
      a('extra.ts#ev', 1),
      a('extra.ts#g', 1),
    ]);
    // The extends clause runs before any static block: its own call of `ev` (and the read of `g` in it) comes first.
    expect(extraMarks()['classExtendsField']).toEqual([
      a('extra.ts#Fields3', 1),
      a('extra.ts#g', 1),
      a('extra.ts#ev', 1),
      a('extra.ts#BaseClass', 1),
      a('extra.ts#xs', 1),
      a('extra.ts#g', 1),
    ]);
    expect(extraMarks()['readWrite']).toEqual([
      a('extra.ts#xl', 1),
      a('extra.ts#xl', 2),
      a('extra.ts#xl', 1),
    ]);
  });

  it('a write by name is noted once it happened, never when its right side throws; any other write is a read and a write first', () => {
    expect(extraMarks()['assignThrows']).toEqual([
      a('extra.ts#boom', 1),
      a('extra.ts#xl', 1),
    ]);
    expect(extraMarks()['arrowAssignThrows']).toEqual([
      a('extra.ts#setXlThrow', 1),
      a('extra.ts#boom', 1),
      a('extra.ts#xl', 1),
    ]);
    expect(extraMarks()['arrowAssign']).toEqual([
      a('extra.ts#setXl', 1),
      a('extra.ts#xl', 1),
      a('extra.ts#xl', 2),
    ]);
    expect(extraMarks()['labeled']).toEqual([
      a('extra.ts#xl', 3),
      a('extra.ts#xl', 2),
      a('extra.ts#xl', 1),
    ]);
    expect(extra()['arrowAssign']).toEqual({ ret: [4, 4], ev: [] });
    expect(extra()['arrowAssignAnon']).toEqual({
      ret: ['xf', 'xf', true],
      ev: [],
    });
    expect(extra()['assignConst']).toEqual({
      thrown: 'TypeError: Assignment to constant variable.',
      ev: [],
    });
    expect((extra()['tdz'] as { ret: unknown[] }).ret[0]).toEqual([
      'ReferenceError',
      "Cannot access 'xz' before initialization",
    ]);
    const table = JSON.parse(
      readFileSync(join(root, 'instrumented.json'), 'utf8'),
    );
    expect(table['extra.ts']?.code).toContain(
      'globalThis.__alibi_a("extra.ts#xf", 2, xf = () =>',
    );
  });

  it('what a class evaluates when it is defined is marked in front of its statement', () => {
    const table = JSON.parse(
      readFileSync(join(root, 'instrumented.json'), 'utf8'),
    );
    const call = (name: string) =>
      `globalThis.__alibi_a("extra.ts#${name}", 1);`;
    expect(table['extra.ts']?.code).toContain(
      `${call('deco')}${call('tag')}${call('keyName')}${call('decoVar')}@deco(tag) class Defined`,
    );
  });
});

describe('positions after the insertions', () => {
  it('writes an inline snapshot under -u into the test that asked for it, and maps stack lines and columns', () => {
    const table = JSON.parse(
      readFileSync(join(root, 'instrumented.json'), 'utf8'),
    );
    expect(table['snap-marked/snap.spec.ts']?.code).toContain('__alibi_a');
    const before = run(root, false, 'snap-plain/*.spec.ts', true);
    const after = run(root, true, 'snap-marked/*.spec.ts', true);
    const written = (copy: string) =>
      readFileSync(join(root, copy, 'snap.spec.ts'), 'utf8');
    const lines = written('snap-plain').split('\n');
    expect(lines[6]).toBe(
      "it('inline', () => { expect(o).toMatchInlineSnapshot(`",
    );
    expect(lines[7]).toBe('  {');
    expect(lines.some((l) => l.includes('toMatchInlineSnapshot(`"v2"`)'))).toBe(
      true,
    );
    expect(written('snap-plain')).toMatch(/:\d+:\d+\)?"`\); \}\);$/);
    expect(written('snap-marked')).toBe(written('snap-plain'));
    const failed = [...tests(before).values()].filter(
      (t) => t.state === 'failed',
    );
    expect(failed.map((t) => [t.name, t.errors[0]?.frames[0]])).toEqual([
      ['throws', 'snap.spec.ts:5:24'],
      ['assert', 'snap.spec.ts:6:34'],
    ]);
    expect([...tests(after).values()]).toEqual([...tests(before).values()]);
  });
});

describe('the stack of an error from a class definition', () => {
  /**
   * V8 gives a class declaration no source position of its own: the frame of the code that defines it stands at
   * the last position before it, which is the function's parameter list when nothing came first. The mark put in
   * front is such a position, and plain runs themselves differ by the next transform's map: the parameter list
   * as written in JavaScript, the function's name through TypeScript. No map of the insertions gives both.
   */
  const DECLARED = ['decl', 'declCall', 'field', 'fieldCall', 'second'];

  it('is the same frame by frame, but for the frame that defines a class declaration', () => {
    const before = tests(run(root, false, 'stack/*.spec.ts'));
    const after = tests(run(root, true, 'stack/*.spec.ts'));
    expect([...before.keys()].length).toBe(STACK_SHAPES.length * 2);
    const differ = [...before.keys()].filter(
      (key) =>
        JSON.stringify(after.get(key)) !== JSON.stringify(before.get(key)),
    );
    expect(differ).toEqual(DECLARED.map((n) => `s.spec.ts > ts ${n}`));
    const lines = (path: string) => (FILES[path] ?? '').split('\n');
    const column = (line: string, n: string, mark: string) =>
      line.indexOf(mark, line.indexOf(`function ${n}(`)) + 1;
    for (const n of DECLARED) {
      const at = lines('stack/h.ts').findIndex((l) =>
        l.includes(`function ${n}(`),
      );
      const ts = lines('stack/h.ts')[at] ?? '';
      const js = lines('stack/h.js')[at] ?? '';
      const plainTs = before.get(`s.spec.ts > ts ${n}`)?.errors[0];
      const markedTs = after.get(`s.spec.ts > ts ${n}`)?.errors[0];
      const plainJs = before.get(`s.spec.ts > js ${n}`)?.errors[0];
      const defining = (plainTs?.frames.length ?? 0) - 2;
      expect({ ...markedTs, frames: [] }).toEqual({ ...plainTs, frames: [] });
      expect(
        markedTs?.frames.flatMap((f, i) =>
          f === plainTs?.frames[i] ? [] : [i],
        ),
      ).toEqual([defining]);
      const front =
        n === 'fieldCall' || n === 'second'
          ? ts.indexOf('class Q')
          : column(ts, n, '{');
      expect([
        plainTs?.frames[defining],
        markedTs?.frames[defining],
        plainJs?.frames[defining],
      ]).toEqual([
        n === 'second'
          ? `h.ts:${at + 1}:${ts.indexOf('dep;') + 1}`
          : `h.ts:${at + 1}:${column(ts, n, n)}`,
        `h.ts:${at + 1}:${front}`,
        n === 'second'
          ? `h.js:${at + 1}:${js.indexOf('dep;') + 1}`
          : `h.js:${at + 1}:${column(js, n, '(')}`,
      ]);
    }
  });
});

// The forms, written into the project as files. They are data: each line is one line of a file.
FILES['package.json'] = ['{ "type": "module" }'].join('\n');
FILES['tsconfig.json'] = [
  '{ "compilerOptions": { "target": "ES2022", "module": "ESNext", "moduleResolution": "bundler", "experimentalDecorators": true, "useDefineForClassFields": true, "strict": true, "verbatimModuleSyntax": true } }',
].join('\n');
FILES['vitest.config.mjs'] = [
  "import { readFileSync } from 'node:fs';",
  "import { join, relative } from 'node:path';",
  'const root = import.meta.dirname;',
  "const table = process.env.ALIBI_MARK === '1' ? JSON.parse(readFileSync(join(root, 'instrumented.json'), 'utf8')) : {};",
  'const plugin = {',
  "  name: 'alibi-instrument-probe',",
  "  enforce: 'pre',",
  '  transform(code, id) {',
  "    const entry = table[relative(root, id.split('?')[0])];",
  '    if (entry === undefined) return;',
  '    if (code !== entry.original) throw new Error(`the plugin was handed other text than the file: ${id}`);',
  '    return { code: entry.code, map: entry.map };',
  '  },',
  '};',
  'export default {',
  '  root,',
  "  cacheDir: join(root, '.vite-cache'),",
  '  plugins: [plugin],',
  '  test: {',
  '    fsModuleCache: false,',
  "    include: [process.env.ALIBI_INCLUDE ?? '*.spec.ts'],",
  "    setupFiles: ['./setup.ts'],",
  "    reporters: ['./reporter.mjs'],",
  '    includeTaskLocation: true,',
  "    pool: 'forks',",
  '    maxWorkers: 1,',
  '  },',
  '};',
].join('\n');
FILES['reporter.mjs'] = [
  "import { writeFileSync } from 'node:fs';",
  "import { basename } from 'node:path';",
  'const error = (e) => ({',
  '  name: String(e.name),',
  "  message: String(e.message).split('\\n')[0],",
  "  frames: (e.stacks ?? []).filter((s) => !s.file.includes('node_modules')).map((s) => `${basename(s.file)}:${s.line}:${s.column}`),",
  '});',
  'export default class {',
  '  onTestRunEnd(modules, unhandled) {',
  '    const out = modules.map((m) => ({',
  '      path: basename(m.moduleId),',
  '      errors: [...m.errors(), ...[...m.children.allSuites()].flatMap((s) => s.errors())].map(error),',
  '      tests: [...m.children.allTests()].map((t) => {',
  '        const r = t.result();',
  '        return { name: t.fullName, state: r.state, location: t.location, errors: (r.errors ?? []).map(error) };',
  '      }),',
  '    }));',
  '    writeFileSync(`${process.env.ALIBI_OUT}/report.json`, JSON.stringify({ modules: out, unhandled: unhandled.map(error) }, null, 1));',
  '  }',
  '}',
].join('\n');
FILES['setup.ts'] = [
  'const g = globalThis as any;',
  'g.__alibi_log = [];',
  'g.__alibi_h = (k: string) => { g.__alibi_log.push(`h ${k}`); };',
  'g.__alibi_r = (k: string) => { g.__alibi_log.push(`r ${k}`); };',
  'g.__alibi_a = (k: string, bits: number, v?: unknown) => { g.__alibi_log.push(`a ${k} ${bits}`); return v; };',
  'g.__alibi_t = (k: string) => { g.__alibi_log.push(`t ${k}`); };',
  'g.__alibi_w = (k: string, v: unknown) => { g.__alibi_log.push(`w ${k}`); return v; };',
  'g.__alibi_d = (k: string) => { g.__alibi_log.push(`d ${k}`); return (p: Promise<unknown>) => p.then((v) => v, (e) => { throw e; }); };',
].join('\n');
FILES['forms.ts'] = [
  'const g = globalThis as any;',
  'g.__ev ??= [];',
  "export const ev = (s: string) => { g.__ev.push('U:' + s); };",
  'const dflt = <T,>(s: string, v: T): T => { ev(s); return v; };',
  "const thrower = (m: string): never => { ev('throwing ' + m); throw new RangeError(m); };",
  "function deco(tag: string) { return (_t: any, _k?: any, d?: any) => { ev('decorate ' + tag); return d; }; }",
  'enum Color { Red = 1, Blue = Red + 1 }',
  'type Shape = { k: number };',
  '',
  "export function fa(this: unknown, a: number, b?: number) { 'use strict';  ev('fa body'); return [a, b, arguments.length, new.target === undefined, this === undefined]; }",
  "export function faBefore(a: number) {  'use strict'; ev('faBefore body'); return [a, arguments.length]; }",
  'export function fb(cb = () => 1) {  return cb.name; }',
  'export function fbClass(K = class {}) {  return K.name; }',
  "export function fc({ x = dflt('x default', 5), y: [z = dflt('z default', 7)] = [] } = {}, w = dflt('w default', 9)) {  ev('fc body'); return [x, z, w, arguments.length]; }",
  "export function fcThrow(a = thrower('in default')) {  ev('fcThrow body'); return a; }",
  'export const fd = (a: number): number => a * 2;',
  'export const fe = () => ({ k: 1 });',
  'export const feSat = () => ({ k: 1 }) satisfies Shape;',
  'export const feAs = (u: unknown) => u as number;',
  'export const ff = async (a: number) => a + (await Promise.resolve(1));',
  "export const ffThrow = async () => thrower('async arrow');",
  'export const fgen = <T,>(a: T): T => a;',
  "export class Base { constructor(public tag: string) {  ev('Base ctor new.target=' + new.target.name); } }",
  "export class Derived extends Base { field = dflt('Derived field', 1); constructor(a: string) {  ev('Derived before super'); super(a); ev('Derived after super field=' + this.field); } }",
  "export class DerivedPP extends Base { constructor(public extra: string, a: string) {  ev('DerivedPP before super'); super(a); ev('DerivedPP after super extra=' + this.extra); } }",
  "export class PP { constructor(private a: number, public b = 2) {  ev('PP body a=' + (this as any).a + ' b=' + this.b); } }",
  "export class FI { handler = () => 1; static sfield = dflt('static field', 3); }",
  'export class G {',
  '  #v = 1;',
  '  get v() {  return this.#v; }',
  "  set v(x: number) {  ev('set v'); this.#v = x; }",
  '  m(a: number, ...rest: number[]) {  return [a, rest.length, arguments.length]; }',
  "  static s() {  return 's'; }",
  "  #p() {  return 'p'; }",
  '  callP() {  return this.#p(); }',
  "  @deco('method') dm(a: number) {  ev('dm body'); return a + Color.Blue; }",
  '}',
  'export const obj = {',
  '  meth(a: number) {  return a; },',
  '  get g() {  return 1; },',
  "  set g(_v: number) {  ev('obj set'); },",
  "  async am() {  ev('am sync'); await null; ev('am after await'); return 2; },",
  "  *gm() {  ev('gm body'); yield 1; },",
  '  arrowProp: (a: number) => a,',
  '};',
  "export async function fk() {  ev('fk sync part'); await null; ev('fk after await'); return 'k'; }",
  "export function* fl(a = dflt('gen default', 1)) {  ev('gen body'); yield a; }",
  "export async function* fasyncgen() {  ev('async gen body'); yield 1; }",
  "export class M { static x = 1; static {  ev('static block'); M.x = 2; } }",
  'export function overload(a: string): string;',
  'export function overload(a: any) {  return a; }',
  'export const fexpr = function named(a: number) {  return [a, named.name]; };',
  'export let fw: any = 0;',
  'export async function fAwait() { fw = await Promise.resolve(5); return fw; }',
  'export const fAwaitArrow = async () => fw = await Promise.resolve(6);',
  "export const fAwaitThrow = async () => fw = await Promise.reject(new RangeError('rejected'));",
  'export function* fYield() { fw = yield 1; return fw; }',
  'export const fYieldStar = function* () { fw = yield* [1, 2]; };',
].join('\n');
FILES['forms.spec.ts'] = [
  "import { it } from 'vitest';",
  "import { writeFileSync } from 'node:fs';",
  'const g = globalThis as any;',
  'g.__ev = [];',
  'const take = () => { const e = g.__ev.slice(); g.__ev.length = 0; return e; };',
  'const loadEv: string[] = [];',
  "it('forms', async () => {",
  "  const F = await import('./forms');",
  '  loadEv.push(...take());',
  '  const res: Record<string, any> = { load: loadEv };',
  '  const probe = async (name: string, fnOrGet: any, run: () => any) => {',
  '    const o: any = {};',
  "    try { if (typeof fnOrGet === 'function') { o.length = fnOrGet.length; o.name = fnOrGet.name; } } catch (e: any) { o.meta = 'x' + e.message; }",
  "    try { let v = run(); if (v && typeof v.then === 'function') { o.syncEvents = take(); v = await v; } o.ret = v; } catch (e: any) { o.thrown = `${e?.constructor?.name}: ${e?.message}`; }",
  "    if (o.ret && typeof o.ret.then === 'function') o.ret = 'promise';",
  '    o.events = take();',
  '    res[name] = o;',
  '  };',
  "  await probe('fa', F.fa, () => F.fa.call(undefined, 1));",
  "  await probe('fa new', F.fa, () => { const r: any = new (F.fa as any)(1, 3, 4); return typeof r; });",
  "  await probe('faBefore', F.faBefore, () => F.faBefore(1));",
  "  await probe('fb', F.fb, () => F.fb());",
  "  await probe('fbClass', F.fbClass, () => F.fbClass());",
  "  await probe('fc', F.fc, () => F.fc());",
  "  await probe('fc partial', F.fc, () => F.fc({ x: 1, y: [undefined] } as any, 3));",
  "  await probe('fc null', F.fc, () => F.fc(null as any));",
  "  await probe('fc y null', F.fc, () => F.fc({ y: null } as any));",
  "  await probe('fcThrow', F.fcThrow, () => F.fcThrow());",
  "  await probe('fd', F.fd, () => F.fd(3));",
  "  await probe('fe', F.fe, () => F.fe());",
  "  await probe('feSat', F.feSat, () => F.feSat());",
  "  await probe('feAs', F.feAs, () => F.feAs(4));",
  "  await probe('ff', F.ff, () => F.ff(1));",
  "  await probe('ffThrow', F.ffThrow, () => F.ffThrow().catch((e: any) => 'rejected ' + e.message));",
  "  await probe('fgen', F.fgen, () => F.fgen('t'));",
  "  await probe('Base', F.Base, () => new F.Base('b').tag);",
  "  await probe('Derived', F.Derived, () => { const d = new F.Derived('d'); return [d.tag, d.field, Object.keys(d)]; });",
  "  await probe('Derived call w/o new', F.Derived, () => (F.Derived as any)('x'));",
  "  await probe('DerivedPP', F.DerivedPP, () => { const d = new F.DerivedPP('e', 'd'); return [d.tag, d.extra, Object.keys(d)]; });",
  "  await probe('PP', F.PP, () => { const p = new F.PP(1); return Object.keys(p); });",
  "  await probe('FI', F.FI, () => { const f = new F.FI(); return [f.handler.name, f.handler(), F.FI.sfield]; });",
  "  const desc = Object.getOwnPropertyDescriptor(F.G.prototype, 'v')!;",
  "  await probe('G get', desc.get, () => new F.G().v);",
  "  await probe('G set', desc.set, () => { const x = new F.G(); x.v = 5; return x.v; });",
  "  await probe('G m', F.G.prototype.m, () => new F.G().m(1, 2, 3));",
  "  await probe('G s', F.G.s, () => F.G.s());",
  "  await probe('G callP', F.G.prototype.callP, () => new F.G().callP());",
  "  await probe('G dm', F.G.prototype.dm, () => new F.G().dm(1));",
  "  const od = Object.getOwnPropertyDescriptor(F.obj, 'g')!;",
  "  await probe('obj meth', F.obj.meth, () => F.obj.meth(4));",
  "  await probe('obj get', od.get, () => F.obj.g);",
  "  await probe('obj set', od.set, () => { F.obj.g = 1; return 'set'; });",
  "  await probe('obj am', F.obj.am, () => { const p = F.obj.am(); g.__ev.push('U:caller after call'); return p; });",
  "  await probe('obj gm call', F.obj.gm, () => { const it = F.obj.gm(); g.__ev.push('U:after call'); const v = it.next(); return v; });",
  "  await probe('obj arrowProp', F.obj.arrowProp, () => F.obj.arrowProp(1));",
  "  await probe('fk', F.fk, () => { const p = F.fk(); g.__ev.push('U:caller after call'); return p; });",
  "  await probe('fl', F.fl, () => { const it = F.fl(); g.__ev.push('U:after call'); const v = it.next(); g.__ev.push('U:after next'); return v; });",
  "  await probe('fasyncgen', F.fasyncgen, () => { const it = F.fasyncgen(); g.__ev.push('U:after call'); return it.next(); });",
  "  await probe('M', F.M, () => F.M.x);",
  "  await probe('overload', F.overload, () => F.overload('o'));",
  "  await probe('fexpr', F.fexpr, () => F.fexpr(1));",
  "  await probe('fAwait', F.fAwait, () => F.fAwait());",
  "  await probe('fAwaitArrow', F.fAwaitArrow, () => F.fAwaitArrow().then((v: any) => [v, F.fw]));",
  "  await probe('fAwaitThrow', F.fAwaitThrow, () => F.fAwaitThrow().catch((e: any) => ['rejected', e.message, F.fw]));",
  "  await probe('fYield', F.fYield, () => { const it = F.fYield(); const a = it.next(); return [a, it.next(7), F.fw]; });",
  "  await probe('fYieldStar', F.fYieldStar, () => { const it = F.fYieldStar(); return [it.next(), it.next(), it.next(), F.fw]; });",
  '  res.markers = (g.__alibi_log as string[]).length;',
  '  writeFileSync(`${process.env.ALIBI_OUT}/forms.json`, JSON.stringify(res, null, 1));',
  '});',
].join('\n');
FILES['fix.spec.ts'] = [
  "import { test as base, expect } from 'vitest';",
  'const test = base.extend<{ db: string; other: number }>({',
  "  db: async ({}, use) => {  await use('db-value'); },",
  '  other: async ({ db }, use) => {  await use(db.length); },',
  '});',
  "test('uses fixtures', async ({ db, other }) => {  expect([db, other]).toEqual(['db-value', 8]); });",
  "test('arrow expr body', ({ other }) => expect(other).toBe(8));",
  "test('default in pattern', ({ other = 5 }) => {  expect(other).toBe(8); });",
  "const named = async ({ db }: any) => { expect(db).toBe('db-value'); };",
  "test('named callback with a destructured first parameter', named);",
  'const ext = test.extend<{ late: string; lateObj: string }>({',
  "  late: async ({ db = 'none' }: any = {}, use: any) => { await use(db); },",
  "  lateObj: async ({ db }: any, use: any) => { await use(db + '!'); },",
  '});',
  "ext('fixture with an object pattern first and a default in it, written in place', ({ late, lateObj }) => { expect([late, lateObj]).toBeDefined(); });",
  "test.beforeEach(({ db }) => { expect(db).toBe('db-value'); });",
  'test(\'read-as-text hand: a marker in the destructured parameter\', ({ other = (globalThis.__alibi_h("hand"), 5) }) => { expect(other).toBe(8); });',
  "test.for([1])('test.for with a default before the context %s', (row = 0, { db }) => { expect([row, db]).toEqual([1, 'db-value']); });",
  "test('a destructured context with a default of its own, written in place', ({ db = 'none' }: any = {}) => { expect(db).toBe('db-value'); });",
  "const namedDefault = async ({ db = 'none' }: any) => { expect(db).toBe('db-value'); };",
  "test('named callback with a default in its destructured first parameter', namedDefault);",
].join('\n');
FILES['fixopen.spec.ts'] = [
  "import { test, expect } from 'vitest';",
  "const lateFixture = async ({ db = 'none' }: any = {}, use: any) => { await use(db); };",
  "const ext2 = test.extend<{ db: string; late2: string }>({ db: async ({}, use) => { await use('db-value'); }, late2: lateFixture });",
  "ext2('fixture-assign-pattern: a default in an object pattern with a default, not in place', ({ late2 }) => { expect(late2).toBe('db-value'); });",
].join('\n');
FILES['dep.ts'] = [
  "export let y: any = { tag: 'y-obj', m(this: any) { return this?.tag; } };",
  "export let yf: any = function (this: any) { return this === undefined ? 'this undefined' : 'this set'; };",
  "export let ytag: any = (s: TemplateStringsArray, ...v: unknown[]) => s.raw.join('|') + v.length;",
  'export let ynum = 1;',
  'export const setY = (v: any) => { y = v; };',
].join('\n');
FILES['bind.ts'] = [
  "import { y, yf, ytag, ynum, setY } from './dep';",
  'const g = globalThis as any;',
  "export let x: any = { tag: 'x-obj', a: { b: 0 }, m(this: any) { return this?.tag; } };",
  "export let xf: any = function (this: any) { return this === undefined ? 'this undefined' : 'this set'; };",
  'export let xs: any = 5;',
  'export let xn = 1;',
  "export let xstr: any = '';",
  'export let xu: any;',
  'export { x as xAlias };',
  'const o: any = { p: 0 };',
  'export const cases: Record<string, () => unknown> = {',
  '  methodCall: () => x.m(),',
  '  callTarget: () => xf(),',
  '  callNonFn: () => xs(),',
  '  callUndefinedMember: () => xu.m(),',
  '  optionalCall: () => xu?.m(),',
  '  typeofRead: () => typeof x,',
  '  taggedTemplate: () => xf`a${1}b`,',
  "  shorthand: () => { const r = { x }; return Object.keys(r).concat(r.x === x ? 'same' : 'diff'); },",
  '  newTarget: () => { class K { v = 1; } const Kref = K; return new Kref().v; },',
  '  extendsRead: () => { class B { b = 2; } const Bref = B; class C extends Bref {} return new C().b; },',
  '  nonNullAs: () => (x! as any).tag,',
  '  plainWrite: () => { const r = (xn = xn + 1); return [r, xn]; },',
  "  writeUsesSelf: () => { xstr = xstr + 'a'; return xstr; },",
  '  compound: () => { const r = (xn += 10); return [r, xn]; },',
  "  compoundStr: () => { const r = (xstr += 'z'); return [r, xstr]; },",
  '  postInc: () => { const r = xn++; return [r, xn]; },',
  '  preDec: () => { const r = --xn; return [r, xn]; },',
  '  logicalOrAssignTruthy: () => { const r = xs ||= 99; return [r, xs]; },',
  "  logicalNullishAssign: () => { const r = xu ??= 'set'; return [r, xu]; },",
  '  arrayDestructure: () => { const r = ([xn, o.p] = [7, 8]); return [r, xn, o.p]; },',
  '  objectDestructure: () => { const r = ({ xn } = { xn: 42 }); return [r, xn]; },',
  '  forOf: () => { const seen: number[] = []; for (xn of [1, 2, 3]) seen.push(xn); return [seen, xn]; },',
  '  forOfEmpty: () => { for (xn of []) {} return xn; },',
  '  propertyWrite: () => { x.a.b = 5; return x.a.b; },',
  "  deleteProp: () => { const r = delete x.a; return [r, 'a' in x]; },",
  "  exportAliasStillLive: () => 'checked in spec',",
  '  importRead: () => y.tag,',
  '  importMethodCall: () => y.m(),',
  '  importCallTarget: () => yf(),',
  '  importTag: () => ytag`p${1}q${2}r`,',
  '  importTypeof: () => typeof yf,',
  '  importShorthand: () => { const r = { y }; return r.y === y; },',
  "  importLive: () => { setY({ tag: 'replaced', m() { return 'r'; } }); return y.tag; },",
  '  importWrite: () => { (ynum as any) = 5; return ynum; },',
  '  importCallNonFn: () => ynum(),',
  '};',
].join('\n');
FILES['bind.spec.ts'] = [
  "import { it } from 'vitest';",
  "import { writeFileSync } from 'node:fs';",
  "import * as B from './bind';",
  'const g = globalThis as any;',
  "it('bindings', () => {",
  '  const res: Record<string, any> = {};',
  '  for (const [k, f] of Object.entries(B.cases)) {',
  '    g.__ev = [];',
  '    try { res[k] = { ret: f() }; } catch (e: any) { res[k] = { thrown: `${e.constructor.name}: ${e.message}` }; }',
  '    res[k].ev = g.__ev;',
  '  }',
  "  res.exportAlias = { ret: [B.xAlias === B.x, Object.keys(B).sort().join(',')] };",
  '  res.markers = (g.__alibi_log as string[]).length;',
  '  writeFileSync(`${process.env.ALIBI_OUT}/bind.json`, JSON.stringify(res, null, 1));',
  '});',
].join('\n');
FILES['target.ts'] = [
  "(globalThis as any).__ev?.push('target body');",
  "export const v = 'real';",
].join('\n');
FILES['throws.ts'] = [
  "(globalThis as any).__ev?.push('throws body');",
  "throw new RangeError('load failed');",
].join('\n');
FILES['data.json'] = ['{ "k": 1 }'].join('\n');
FILES['dyn.spec.ts'] = [
  "import { it, expect } from 'vitest';",
  "import { writeFileSync } from 'node:fs';",
  'const g = globalThis as any;',
  'const res: any = {};',
  "it('dynamic', async () => {",
  '  g.__ev = [];',
  "  const m = await import('./target');",
  '  res.relative = [m.v, Object.keys(m)];',
  "  try { await import('./throws'); } catch (e: any) { res.throws = `${e.constructor.name}: ${e.message}`; }",
  "  try { await import('./throws'); } catch (e: any) { res.throwsAgain = `${e.constructor.name}: ${e.message}`; }",
  "  try { await import('./nope'); } catch (e: any) { res.missing = `${e.constructor.name}: ${e.message.split('\\n')[0].replace(/\\/private\\/tmp\\S*/g, '<path>')}`; }",
  "  const name = './target';",
  '  const m2 = await import(/* @vite-ignore */ name);',
  '  res.variable = m2.v === m.v && m2 === m;',
  "  const j = await import('./data.json', { with: { type: 'json' } });",
  '  res.json = j.default;',
  "  const p = import('./target');",
  '  res.notAwaitedIsPromise = p instanceof Promise;',
  '  await new Promise(r => setTimeout(r, 20)); res.events = g.__ev.slice();',
  '});',
  "import { afterAll } from 'vitest';",
  'afterAll(() => writeFileSync(`${process.env.ALIBI_OUT}/dyn.json`, JSON.stringify({ ...res, markers: (g.__alibi_log as string[]).length }, null, 1)));',
].join('\n');
FILES['mocked.spec.ts'] = [
  "import { it, vi, afterAll } from 'vitest';",
  "import { writeFileSync } from 'node:fs';",
  "import { v as staticV } from './target';",
  'const g = globalThis as any;',
  "const h = vi.hoisted(() => ({ value: 'from hoisted' }));",
  "vi.mock('./target', () => ({ v: 'mocked ' + h.value }));",
  'const res: any = {};',
  "it('mocked dynamic', async () => {",
  "  const m = await import('./target');",
  '  res.dynamicMocked = m.v;',
  '  res.staticMocked = staticV;',
  "  const actual = await vi.importActual<any>('./target');",
  '  res.actual = actual.v;',
  '});',
  'afterAll(() => writeFileSync(`${process.env.ALIBI_OUT}/mocked.json`, JSON.stringify({ ...res, markers: (g.__alibi_log as string[]).length }, null, 1)));',
].join('\n');
FILES['suite.spec.ts'] = [
  "import { describe, beforeEach, it, expect, afterAll } from 'vitest';",
  "import { writeFileSync } from 'node:fs';",
  'const g = globalThis as any;',
  'let make = () => ({ v: 1 }); make = make;',
  "describe('suite', () => {",
  '  let fixture: any;',
  '  beforeEach(() => { fixture = make(); });',
  "  it('reads', () => { expect(fixture.v).toBe(1); });",
  "  it('writes a property', () => { fixture.v = 2; expect(fixture.v).toBe(2); });",
  "  it('reads and writes', () => { fixture = fixture.v === 1 ? { v: 3 } : fixture; expect(fixture.v).toBe(3); });",
  '});',
  'afterAll(() => {',
  "  const log = (g.__alibi_log as string[]).filter((l) => l.startsWith('a '));",
  '  writeFileSync(`${process.env.ALIBI_OUT}/suite.json`, JSON.stringify({ $marks: log, markers: log.length }, null, 1));',
  '});',
].join('\n');
FILES['extra.ts'] = [
  'const g = globalThis as any;',
  'g.__ev ??= [];',
  'const ev = (s: string) => { g.__ev.push(s); };',
  'export let xs: any = 5;',
  'export let xnull: any = null;',
  'export let xf: any = undefined;',
  'export let xl: any = 0;',
  'export let xc: any = undefined;',
  'export let xd: any = undefined;',
  "export let xobj: any = { a: { b: 1 }, m() { return 'm'; } };",
  'xs = 5; xnull = null; xobj = xobj;',
  "const boom = (): never => { throw new RangeError('boom'); };",
  'let tdzLoad: unknown = [];',
  'try { xz = 1; } catch (e: any) { tdzLoad = [e.constructor.name, e.message]; }',
  'const setXz = () => xz = 2;',
  'let tdzArrow: unknown = [];',
  'try { setXz(); } catch (e: any) { tdzArrow = [e.constructor.name, e.message]; }',
  'export let xz: any = 0;',
  'const xk: any = 1;',
  'const setXk = () => xk = 3;',
  'const setXl = (v: any) => xl = v;',
  'const setXlThrow = () => xl = boom();',
  'const setXfAnon = () => xf = () => 3;',
  'const setXcAnon = () => xc = class {};',
  'const setXlCall = () => xl = xs();',
  'const setXlNew = () => xl = new xs();',
  'const setXlSpread = () => xl = [...xs];',
  'const setXlNull = () => xl = xnull.a;',
  'function asiAfter() {',
  '  const out: unknown[] = []',
  '  xl = 1',
  '  ;[xl].forEach((v) => out.push(v))',
  '  xl = [5, 6]',
  '  [1]',
  '  out.push(xl)',
  '  xl = 2',
  '  ;(out as any).p = xl',
  '  xl = out.length',
  '  return [out, (out as any).p, xl]',
  '}',
  'function anonDefault(cb = () => 1) { return cb.name; }',
  'function anonDefaultHand(cb = (globalThis.__alibi_h("hand"), () => 1)) { return cb.name; }',
  'function anonClassDefault(K = class {}) { return K.name; }',
  'function anonClassDefaultHand(K = (globalThis.__alibi_h("hand"), class {})) { return K.name; }',
  'function patternDefault({ y: [z] = [] }: any = {}) { return z; }',
  'function patternDefaultHand({ y: [z] = (globalThis.__alibi_h("hand"), []) }: any = {}) { return z; }',
  'function patternRead([a] = xs) { return a; }',
  'function strictNoSemi(this: unknown) {',
  "  'use strict'",
  '  return this === undefined',
  '}',
  'function asi() {',
  '  const out: unknown[] = []',
  '  out.push(xobj.m())',
  '  xobj.a.b = 2',
  '  xobj.m?.()',
  '  ;[xs].forEach((v) => out.push(v))',
  '  out.push(xobj.a.b)',
  '  return out',
  '}',
  "function* genStart(a = (ev('gen default'), 1)) { ev('gen body'); yield a; }",
  'function shell(this: any, a: number, b = xs, ...rest: number[]) { return [this?.t, a, b, rest.length, arguments.length, new.target === undefined]; }',
  'const arrowShell = (a: number, b = xs) => [a, b];',
  'export enum Color { Red = 1, Blue = Red + 1 }',
  'export let base = 3; base = 3;',
  'class BaseClassDef {}',
  'export let BaseClass: any = BaseClassDef; BaseClass = BaseClassDef;',
  'export enum E2 { A = base, B = A * 2 }',
  'export namespace N { export let n = 1; export function f(a: number = n): number { return a; } }',
  'export abstract class Abs { abstract m(): void; c(this: Abs, a?: number, b: number = 2): number[] { return [a ?? -1, b]; } }',
  'export class Impl extends Abs { m(): void {} }',
  "function deco(tag: string) { return (_t: any, _k?: any, d?: any) => { ev('decorate ' + tag); return d; }; }",
  "export let tag = 'T'; tag = 'T';",
  "export let decoVar = deco('var'); decoVar = decoVar;",
  'export class Dec {',
  '  declare d: number;',
  '  f!: number;',
  "  constructor(private readonly p: string = 'p', public q?: number) {}",
  '  @deco(tag) m<T>(a: T = 1 as T): T { return a; }',
  '  @decoVar n() { return this.p; }',
  '}',
  'export const gen = <T,>(a: T = 1 as any): T => a satisfies T;',
  'export function over(a: string): string;',
  'export function over(a: number): number;',
  'export function over(a: any) { return a; }',
  'export let tv: any = { m() { return 1; } }; tv = tv;',
  "export let keyName = 'k'; keyName = 'k';",
  'class Fields { f = xobj.a.b; g = () => xs; h = function () {}; static s = xs; }',
  "@deco(tag) class Defined { [keyName] = 1; @decoVar m() { return 'm'; } }",
  'const arrowRead = () => xobj.a.b;',
  'class Fields2 { k = class { static s = xs; }; }',
  "function classDefault(K = class { static s = xs; static t = ev('t'); }) { return [K.name, Object.getOwnPropertyNames(K)]; }",
  "class Fields3 { k = class extends (ev('ext'), BaseClass) { static s = ev('s', xs); }; }",
  'const fns: Record<string, unknown> = { anonDefault, anonDefaultHand, patternRead, shell, arrowShell, genStart, strictNoSemi, gen, over };',
  'export const meta = () => Object.fromEntries(Object.entries(fns).map(([k, f]) => [k, [(f as any).name, (f as any).length]]));',
  'export const cases: Record<string, () => unknown> = {',
  '  anonDefault: () => anonDefault(),',
  '  anonDefaultHand: () => anonDefaultHand(),',
  '  anonClassDefault: () => anonClassDefault(),',
  '  anonClassDefaultHand: () => anonClassDefaultHand(),',
  '  patternNull: () => patternDefault({ y: null }),',
  '  patternNullHand: () => patternDefaultHand({ y: null }),',
  '  patternRead: () => patternRead(),',
  '  callNonFn: () => xs(),',
  '  callNonFnHand: () => (globalThis.__alibi_r("hand"), xs)(),',
  '  memberNonFn: () => xs.foo(),',
  '  newNonCtor: () => new xs(),',
  '  tagNonFn: () => xs`a`,',
  '  optionalCallNonFn: () => xs?.(),',
  '  readNull: () => xnull.a,',
  '  forOfNonIterable: () => { for (const a of xs) ev(String(a)); },',
  '  spreadArray: () => [...xs],',
  '  spreadCall: () => Math.max(...xs),',
  '  arrayDestructDecl: () => { const [a] = xs; return a; },',
  '  objectDestructNull: () => { const { a } = xnull; return a; },',
  '  destructAssignNull: () => { let a; ({ a } = xnull); return a; },',
  "  forOfWriteNonIterable: () => { for (xl of xs) ev('never'); },",
  '  destructWriteNull: () => { ({ a: xl } = xnull); },',
  '  yieldStar: () => { function* gs() { yield* xs; } return [...gs()]; },',
  '  assignAnon: () => { xf = () => 1; return xf.name; },',
  '  assignAnonClass: () => { xc = class {}; return xc.name; },',
  '  logicalAnon: () => { xd = undefined; xd ??= function () {}; return xd.name; },',
  '  destructDefaultAnon: () => { [xf = () => 2] = []; return xf.name; },',
  '  propWriteNull: () => { xnull.a = 1; },',
  '  strictNoSemi: () => strictNoSemi(),',
  '  asi: () => asi(),',
  "  genStart: () => { const it = genStart(); ev('after call'); const v = it.next(); ev('after next'); return v; },",
  "  shellCall: () => shell.call({ t: 't' }, 1),",
  '  shellNew: () => { const r: any = new (shell as any)(1, 2, 3); return typeof r; },',
  '  arrowShell: () => arrowShell(1),',
  '  enumRead: () => [Color.Blue, E2.A, E2.B],',
  '  namespaceFn: () => N.f(),',
  '  abstractMethod: () => new Impl().c(),',
  '  decorated: () => { const d = new Dec(); return [d.m(), d.n(), d.q, Object.keys(d)]; },',
  '  genericArrow: () => gen(),',
  "  overloads: () => [over(1), over('a')],",
  '  nonNull: () => tv!.m() as number,',
  '  angle: () => (<any>tv).m(),',
  '  asCall: () => (tv as { m(): number }).m(),',
  '  typeArgs: () => tv.m<number>(),',
  '  nonNullWrite: () => { tv! = tv; (tv as any) = tv; return typeof tv; },',
  '  notInList: () => { if (xs) xl = xs + 1; else xl = 0; return xl; },',
  '  arrowRead: () => arrowRead(),',
  '  fields: () => { const f = new Fields(); return [f.f, f.g.name, f.g(), f.h.name, Fields.s]; },',
  '  definedClass: () => { const d: any = new Defined(); return [Object.keys(d), d.m(), Defined.name]; },',
  '  readWrite: () => { xl = xl + 1; return xl; },',
  '  anonymousClassField: () => new Fields2().k.name,',
  '  classDefault: () => classDefault(),',
  '  classExtendsField: () => { const k = new Fields3().k; return [k.name, Object.getOwnPropertyNames(k), (k as any).s]; },',
  '  assignThrows: () => { try { xl = boom(); } catch (e: any) { return [e.message, xl]; } },',
  '  arrowAssign: () => [setXl(4), xl],',
  '  arrowAssignThrows: () => { try { setXlThrow(); } catch (e: any) { return [e.message, xl]; } },',
  '  arrowAssignAnon: () => { const r = setXfAnon(); return [r.name, xf.name, r === xf]; },',
  '  arrowAssignClass: () => { const r = setXcAnon(); return [r.name, xc.name, r === xc]; },',
  '  assignConst: () => { xk = 2; },',
  '  arrowAssignConst: () => setXk(),',
  '  tdz: () => [tdzLoad, tdzArrow, xz],',
  '  labeled: () => { lbl: xl = 9; lbl2: { xl = 10; break lbl2; } return xl; },',
  '  asiAfter: () => asiAfter(),',
  '  callNonFnAssign: () => { xl = xs(); },',
  '  arrowCallNonFn: () => setXlCall(),',
  '  newNonCtorAssign: () => { xl = new xs(); },',
  '  arrowNewNonCtor: () => setXlNew(),',
  '  spreadAssign: () => { xl = [...xs]; },',
  '  arrowSpread: () => setXlSpread(),',
  '  readNullAssign: () => { xl = xnull.a; },',
  '  arrowReadNull: () => setXlNull(),',
  '};',
].join('\n');
FILES['extra.spec.ts'] = [
  "import { it } from 'vitest';",
  "import { writeFileSync } from 'node:fs';",
  'const g = globalThis as any;',
  'g.__ev = [];',
  "it('extra', async () => {",
  "  const E = await import('./extra');",
  '  const res: Record<string, any> = { load: g.__ev.slice(), meta: E.meta(), $marks: {} };',
  '  for (const [k, f] of Object.entries(E.cases)) {',
  '    g.__ev = [];',
  '    const before = (g.__alibi_log as string[]).length;',
  '    try { res[k] = { ret: f() }; } catch (e: any) { res[k] = { thrown: `${e.constructor.name}: ${e.message}` }; }',
  '    res[k].ev = g.__ev;',
  "    res.$marks[k] = (g.__alibi_log as string[]).slice(before).filter((l) => l.startsWith('a '));",
  '  }',
  "  res.markers = (g.__alibi_log as string[]).filter((l) => !l.endsWith(' hand')).length;",
  '  writeFileSync(`${process.env.ALIBI_OUT}/extra.json`, JSON.stringify(res, null, 1));',
  '});',
].join('\n');
FILES['snap.spec.ts'] = [
  "import { it, expect } from 'vitest';",
  'let v: any = undefined; v = undefined;',
  'let o: any = { a: 1 }; o = o;',
  "let s = 'v2'; s = 'v2';",
  "it('throws', () => { v.boom(); });",
  "it('assert', () => { expect(o.a).toBe(2); });",
  "it('inline', () => { expect(o).toMatchInlineSnapshot(); });",
  'it(\'inline existing\', () => { expect(s).toMatchInlineSnapshot(`"v1"`); });',
  "it('stack', () => { const e = new Error('here'); o.stack = e.stack?.split('\\n').find((l) => l.includes('snap.spec.ts'))?.replace(/^.*snap\\.spec\\.ts/, ''); expect(o.stack).toBeTypeOf('string'); });",
  "it('last', () => { expect(o.stack).toMatchInlineSnapshot(); });",
].join('\n');

const STACK_SHAPES = [
  'decl',
  'declCall',
  'expr',
  'exprCall',
  'anon',
  'anonCall',
  'inserted',
  'insertedCall',
  'field',
  'fieldCall',
  'second',
];
FILES['stack/h.ts'] = [
  'export let dep = 1;',
  'export function boom(m: string): never { throw new Error(m); }',
  "export function decl() { class Q { static { throw new Error('decl'); } } return Q; }",
  "export function declCall() { class Q { static { boom('declCall'); } } return Q; }",
  "export function expr() { const K = class Named { static { throw new Error('expr'); } }; return K; }",
  "export function exprCall() { const K = class Named { static { boom('exprCall'); } }; return K; }",
  "export function anon() { const K = class { static { throw new Error('anon'); } }; return K; }",
  "export function anonCall() { const K = class { static { boom('anonCall'); } }; return K; }",
  "export function inserted(K = class { static s = dep; static { throw new Error('inserted'); } }) { return K; }",
  "export function insertedCall(K = class { static s = dep; static t = boom('insertedCall'); }) { return K; }",
  'export function field() { class Q { static s = (null as any).x; } return Q; }',
  "export function fieldCall() { class Q { static s = boom('fieldCall'); } return Q; }",
  "export function second() { dep; class Q { static s = boom('second'); } return Q; }",
].join('\n');
FILES['stack/h.js'] = [
  'export let dep = 1;',
  'export function boom(m) { throw new Error(m); }',
  "export function decl() { class Q { static { throw new Error('decl'); } } return Q; }",
  "export function declCall() { class Q { static { boom('declCall'); } } return Q; }",
  "export function expr() { const K = class Named { static { throw new Error('expr'); } }; return K; }",
  "export function exprCall() { const K = class Named { static { boom('exprCall'); } }; return K; }",
  "export function anon() { const K = class { static { throw new Error('anon'); } }; return K; }",
  "export function anonCall() { const K = class { static { boom('anonCall'); } }; return K; }",
  "export function inserted(K = class { static s = dep; static { throw new Error('inserted'); } }) { return K; }",
  "export function insertedCall(K = class { static s = dep; static t = boom('insertedCall'); }) { return K; }",
  'export function field() { class Q { static s = (null).x; } return Q; }',
  "export function fieldCall() { class Q { static s = boom('fieldCall'); } return Q; }",
  "export function second() { dep; class Q { static s = boom('second'); } return Q; }",
].join('\n');
FILES['stack/s.spec.ts'] = [
  "import { it } from 'vitest';",
  "import * as ts from './h.ts';",
  "import * as js from './h.js';",
  "it('ts decl', () => { ts.decl(); });",
  "it('js decl', () => { js.decl(); });",
  "it('ts declCall', () => { ts.declCall(); });",
  "it('js declCall', () => { js.declCall(); });",
  "it('ts expr', () => { ts.expr(); });",
  "it('js expr', () => { js.expr(); });",
  "it('ts exprCall', () => { ts.exprCall(); });",
  "it('js exprCall', () => { js.exprCall(); });",
  "it('ts anon', () => { ts.anon(); });",
  "it('js anon', () => { js.anon(); });",
  "it('ts anonCall', () => { ts.anonCall(); });",
  "it('js anonCall', () => { js.anonCall(); });",
  "it('ts inserted', () => { ts.inserted(); });",
  "it('js inserted', () => { js.inserted(); });",
  "it('ts insertedCall', () => { ts.insertedCall(); });",
  "it('js insertedCall', () => { js.insertedCall(); });",
  "it('ts field', () => { ts.field(); });",
  "it('js field', () => { js.field(); });",
  "it('ts fieldCall', () => { ts.fieldCall(); });",
  "it('js fieldCall', () => { js.fieldCall(); });",
  "it('ts second', () => { ts.second(); });",
  "it('js second', () => { js.second(); });",
].join('\n');
