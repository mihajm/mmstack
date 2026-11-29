import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createVitest, type TestCase } from 'vitest/node';
import {
  BUILT_FACTS,
  Bundle,
  decode,
  instrumentBuilt,
  instrumentedBefore,
  instrumentKept,
  KEPT_ID,
  keeper as keptIn,
  noteInstrumented,
  sourceFiles,
  walk,
  type Built,
  type Keeper,
  type KeptBuilt,
  type Originals,
} from './bundled';
import { noteOf } from './executor';
import { handover, HANDOVER } from './placed';
import {
  Store,
  instrumentCounted,
  parse,
  places,
  tree,
  type Addon,
  type SourceMap as BuiltMap,
  type FileSummary,
  type Node,
  type Target,
} from '@mmstack/alibi/addon';
import {
  knownGlobals,
  type Parsing,
  alibi,
  Session,
  summarize,
} from '@mmstack/alibi/testing';

vi.mock('../../../alibi/src/lib/parse', async (load) => {
  const real = await load<typeof Parsing>();
  return { ...real, parse: vi.fn(real.parse) };
});

const sha = (text: string) =>
  createHash('sha256').update(text, 'utf8').digest('hex');

/** Where the store keeps the marked output of `id` in the built-in add-on's folder. */
const keptPath = (dir: string, scope: string | undefined, id: string) =>
  join(
    dir,
    'addons',
    'angular',
    ...(scope === undefined ? [] : [sha(scope)]),
    `${sha(KEPT_ID(id))}.json`,
  );

/** How often the built entry `id` was parsed. */
const parses = (id: string) =>
  vi.mocked(parse).mock.calls.filter(([path]) => path === `${id}.js`).length;

const ROOT = '/w';
type Fixture = { id: string; code: string; map: BuiltMap };

/** The tree's originals, made from the summaries of the sources a fixture's map holds. */
function originals(fixture: Fixture) {
  const dir = fixture.id.slice(0, fixture.id.lastIndexOf('/') + 1);
  const texts = new Map<string, string>();
  fixture.map.sources.forEach((s, i) => {
    const text = fixture.map.sourcesContent?.[i];
    if (s !== null && typeof text === 'string') texts.set(`${dir}${s}`, text);
  });
  const files = new Map<string, FileSummary | 'does not parse'>();
  const resolve = new Map<string, Target>();
  const options = { known: knownGlobals(true), runnerGlobals: true };
  for (const [key, text] of texts) {
    const p = parse(key, text);
    const s = p ? summarize(p, options) : 'does not parse';
    files.set(key, s);
    if (s === 'does not parse') continue;
    for (const i of s.loads) {
      const file = `${dir}${i.slice(2)}.ts`;
      resolve.set(
        `${key}\n${i}`,
        i.startsWith('./') && texts.has(file)
          ? { k: 'file', path: file }
          : { k: 'package', name: i, key: i, inlined: false },
      );
    }
  }
  const t = tree({
    files,
    resolve,
    specs: [fixture.id],
    setup: [],
    facts: BUILT_FACTS,
  });
  const o: Originals = {
    text: (path) => texts.get(path),
    fn: (key) => {
      const cut = key.lastIndexOf(':');
      return (
        t.fnAt(key.slice(0, cut), Number(key.slice(cut + 1))) !== undefined ||
        t.suiteBody.has(key)
      );
    },
    shell: (path, offset) => {
      const p = parse(path, texts.get(path) ?? '');
      return p && t.classAt(path, offset, places(p));
    },
    watchedKey: (path, name) => t.watchedKey(path, name),
    spec: (path) => path === fixture.id,
  };
  return { o, t, texts };
}

const bundleOf = (fixture: Fixture, o: Originals) =>
  new Bundle(fixture.code, fixture.map, `${ROOT}/${fixture.id}`, ROOT, o);

/** The built function whose text starts with `head`, with its parent. */
function fnAt(code: string, head: string): { fn: Node; parent?: Node } {
  const parsed = parse('built.js', code);
  let found: { fn: Node; parent?: Node } | undefined;
  walk(parsed?.program, (n, parent) => {
    const start = n['start'] as number;
    const fn = [
      'FunctionDeclaration',
      'FunctionExpression',
      'ArrowFunctionExpression',
    ];
    if (found || !fn.includes(n.type) || !code.startsWith(head, start)) return;
    found = { fn: n, parent };
  });
  if (!found) throw new Error(`no function starts with ${head}`);
  return found;
}

/** The method of the built code whose key is `name`: its function and the method. */
function methodAt(code: string, name: string): { fn: Node; parent?: Node } {
  const parsed = parse('built.js', code);
  let found: { fn: Node; parent?: Node } | undefined;
  walk(parsed?.program, (n) => {
    const key = n['key'] as Node | undefined;
    const method =
      n.type === 'MethodDefinition' ||
      (n.type === 'Property' && n['method'] === true);
    if (found || !method || (key?.['name'] ?? key?.['value']) !== name) return;
    found = { fn: n['value'] as Node, parent: n };
  });
  if (!found) throw new Error(`no method ${name}`);
  return found;
}

const SPEC = 'packages/one/src/lib/b.spec.ts';
const LIB = 'packages/one/src/lib/lib.ts';
const CMP = 'packages/one/src/lib/cmp.ts';
const LAZY = 'packages/one/src/lib/lazy.ts';

/** Every mapping into the source moved by `by` columns, the rest as built. */
function moved(fixture: Fixture, source: string, by: number): Fixture {
  const index = fixture.map.sources.indexOf(source);
  const B64 =
    'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const vlq = (v: number) => {
    let r = v < 0 ? (-v << 1) | 1 : v << 1;
    let out = '';
    do {
      let d = r & 31;
      r >>>= 5;
      if (r > 0) d |= 32;
      out += B64[d];
    } while (r > 0);
    return out;
  };
  const state = [0, 0, 0, 0, 0];
  const mappings = decode(fixture.map.mappings)
    .map((line) => {
      state[0] = 0;
      return line
        .map((s) =>
          s.length >= 4 && s[1] === index
            ? s.map((x, i) => (i === 3 ? x + by : x))
            : [...s],
        )
        .map((s) =>
          s
            .map((x, i) => {
              const d = x - state[i]!;
              state[i] = x;
              return vlq(d);
            })
            .join(''),
        )
        .join(',');
    })
    .join(';');
  return { ...fixture, map: { ...fixture.map, mappings } };
}

const marks = (code: string) =>
  [...code.matchAll(/globalThis\.__alibi_a\(("(?:[^"\\]|\\.)*"), (\d+)[,)]/g)]
    .map((m) => `${JSON.parse(m[1]!)} ${m[2]}`)
    .sort();

describe('built code named through its source map', () => {
  it('reads each map source as the escaped URL esbuild writes: the file it names, a literal % and a name that only looks escaped included', () => {
    const map = (sources: (string | null)[], sourceRoot?: string) => ({
      sources,
      mappings: '',
      ...(sourceRoot === undefined ? {} : { sourceRoot }),
    });
    const id = '/w/out/spec-x.js';
    expect(
      sourceFiles(
        map([
          '../src/%5Bid%5D/x.spec.ts',
          '../src/%28g%29/%7Ba%7D/%21n/x.ts',
          '../src/a b/p%25c/x.ts',
          '../src/a%255Bb/x.ts',
          '../src/%C3%A9/x.ts',
          '../src/bad%zz/x.ts',
          'angular:jit:x',
          null,
        ]),
        id,
      ),
    ).toEqual([
      '/w/src/[id]/x.spec.ts',
      '/w/src/(g)/{a}/!n/x.ts',
      '/w/src/a b/p%c/x.ts',
      '/w/src/a%5Bb/x.ts',
      '/w/src/é/x.ts',
      '/w/src/bad%zz/x.ts',
      undefined,
      undefined,
    ]);
    expect(sourceFiles(map(['x.ts'], '../%5Br%5D'), id)).toEqual([
      '/w/[r]/x.ts',
    ]);
  });

  it('decodes every segment of a real map as trace-mapping does', () => {
    expect(decode(BUNDLE.map.mappings)).toEqual(DECODED_BUNDLE);
    expect(decode(SMALL.map.mappings)).toEqual(DECODED_SMALL);
  });

  it('keys a written function by the start of the original: a declaration, an arrow, a method by its key', () => {
    const { o, texts } = originals(BUNDLE);
    const b = bundleOf(BUNDLE, o);
    const lib = texts.get(LIB)!;
    const at = (head: string) =>
      b.name(fnAt(BUNDLE.code, head).fn, fnAt(BUNDLE.code, head).parent);
    expect(at('function bump')).toEqual({
      k: 'fn',
      key: `${LIB}:${lib.indexOf('function bump')}`,
    });
    expect(at('(n) => n + 1')).toEqual({
      k: 'fn',
      key: `${LIB}:${lib.indexOf('(n: number) => n + 1')}`,
    });
    const add = methodAt(BUNDLE.code, 'add');
    expect(b.name(add.fn, add.parent)).toEqual({
      k: 'fn',
      key: `${LIB}:${lib.indexOf('(a: number')}`,
    });
    const hit = methodAt(BUNDLE.code, 'hit');
    expect(b.name(hit.fn, hit.parent)).toEqual({
      k: 'fn',
      key: `${CMP}:${texts.get(CMP)!.indexOf('() {\n    this.n++')}`,
    });
    const spec = texts.get(SPEC)!;
    expect(at('() => {\n    bump();')).toEqual({
      k: 'fn',
      key: `${SPEC}:${spec.indexOf('() => {\n    bump();')}`,
    });
  });

  it('gives a function the compiler makes and that has no mapping no marker: a factory, a metadata function', () => {
    const { o } = originals(BUNDLE);
    const b = bundleOf(BUNDLE, o);
    const factory = fnAt(BUNDLE.code, 'function Cmp_Factory');
    expect(b.name(factory.fn, factory.parent)).toEqual({ k: 'none' });
    const metadata = fnAt(BUNDLE.code, '() => {\n  (typeof ngDevMode');
    expect(b.name(metadata.fn, metadata.parent)).toEqual({ k: 'none' });
  });

  it('puts a template listener on the shell of its class', () => {
    const { o } = originals(BUNDLE);
    const b = bundleOf(BUNDLE, o);
    const listener = fnAt(
      BUNDLE.code,
      'function Cmp_Template_b_click_0_listener',
    );
    expect(b.name(listener.fn, listener.parent)).toEqual({
      k: 'shell',
      unit: `decl:${CMP}#Cmp`,
      key: undefined,
    });
  });

  it('puts a host binding on the shell of its class', () => {
    const { o } = originals(BUNDLE);
    const b = bundleOf(BUNDLE, o);
    const host = fnAt(BUNDLE.code, 'function Cmp_HostBindings');
    expect(b.name(host.fn, host.parent)).toEqual({
      k: 'shell',
      unit: `decl:${CMP}#Cmp`,
      key: undefined,
    });
  });

  it('keeps a function as lost that maps to no unit and stands in no class', () => {
    const { o } = originals(BUNDLE);
    const b = bundleOf(BUNDLE, o);
    const init = methodAt(BUNDLE.code, LAZY);
    expect(b.name(init.fn, init.parent)).toEqual({
      k: 'lost',
      key: `lost:${LAZY}:0`,
    });
    const load = fnAt(BUNDLE.code, '() => (init_lazy(), lazy_exports)');
    expect(b.name(load.fn, load.parent)).toEqual({
      k: 'lost',
      key: `lost:${SPEC}@${BUNDLE.code.indexOf('() => (init_lazy()')}`,
    });
    const out = instrumentBuilt(
      BUNDLE.code,
      `${ROOT}/${BUNDLE.id}`,
      BUNDLE.map,
      ROOT,
      o,
    );
    expect(out?.lost).toContain(`lost:${LAZY}:0`);
    expect(out?.code).toContain(`globalThis.__alibi_h("lost:${LAZY}:0")`);
  });

  it('gives an entry whose map holds only a virtual source no markers', () => {
    const { o } = originals(BUNDLE);
    expect(HELPERS.map.sources).toEqual(['virtual:builder']);
    expect(bundleOf(HELPERS, o).project()).toBe(false);
    expect(
      instrumentBuilt(
        HELPERS.code,
        `${ROOT}/${HELPERS.id}`,
        HELPERS.map,
        ROOT,
        o,
      ),
    ).toBeUndefined();
  });

  it('gives a function that maps onto a source with no text no marker when the source is a URL with a scheme or a template; any other stays lost', () => {
    const { o } = originals(BUNDLE);
    const textless = {
      ...o,
      text: (p: string) => (p === LIB ? undefined : o.text(p)),
    };
    const fns = [
      fnAt(BUNDLE.code, 'function bump'),
      fnAt(BUNDLE.code, '(n) => n + 1'),
      methodAt(BUNDLE.code, 'add'),
    ];
    const names = (b: Bundle) => fns.map((f) => b.name(f.fn, f.parent));
    const at = (head: string) => `lost:${SPEC}@${BUNDLE.code.indexOf(head)}`;
    expect(names(bundleOf(BUNDLE, textless))).toEqual([
      { k: 'lost', key: at('function bump') },
      { k: 'lost', key: at('(n) => n + 1') },
      { k: 'lost', key: at('add(a, b)') },
    ]);
    const template = { ...textless, template: (p: string) => p === LIB };
    expect(names(bundleOf(BUNDLE, template))).toEqual([
      { k: 'none' },
      { k: 'none' },
      { k: 'none' },
    ]);
    const sources = BUNDLE.map.sources.map((s) =>
      s === 'lib.ts' ? 'angular:test-bed-init' : s,
    );
    const virtual = { ...BUNDLE, map: { ...BUNDLE.map, sources } };
    const b = bundleOf(virtual, o);
    expect(b.project()).toBe(true);
    expect(names(b)).toEqual([{ k: 'none' }, { k: 'none' }, { k: 'none' }]);
    const lost = (f: Fixture) =>
      instrumentBuilt(f.code, `${ROOT}/${f.id}`, f.map, ROOT, o)?.lost;
    expect(lost(virtual)).toEqual(lost(BUNDLE));
  });

  it('never takes a function whose mapping is moved one column for its neighbor: on is lost, back onto a blank is itself', () => {
    const { o, texts } = originals(BUNDLE);
    const lib = texts.get(LIB)!;
    const bump = fnAt(BUNDLE.code, 'function bump');
    const inc = fnAt(BUNDLE.code, '(n) => n + 1');
    const add = methodAt(BUNDLE.code, 'add');
    const names = (b: Bundle) =>
      [bump, inc, add].map((f) => b.name(f.fn, f.parent));
    const on = names(bundleOf(moved(BUNDLE, 'lib.ts', 1), o));
    expect(on.map((n) => n.k)).toEqual(['lost', 'lost', 'lost']);
    expect(on[0]).toEqual({
      k: 'lost',
      key: `lost:${LIB}:${lib.indexOf('function bump') + 1}`,
    });
    expect(names(bundleOf(moved(BUNDLE, 'lib.ts', -1), o))).toEqual(
      names(bundleOf(BUNDLE, o)),
    );
  });

  it('keys the reads and writes of a binding by the original declaration, as the source transform does', () => {
    const { o, t, texts } = originals(BUNDLE);
    const out = instrumentBuilt(
      BUNDLE.code,
      `${ROOT}/${BUNDLE.id}`,
      BUNDLE.map,
      ROOT,
      o,
    );
    expect(out?.unmarked).toEqual([]);
    const source = [LIB, SPEC].flatMap((path) => {
      const p = parse(path, texts.get(path)!)!;
      const r = instrumentCounted(p, path, (n) => t.watchedKey(path, n), {
        spec: path === SPEC,
      });
      return marks(r.result?.code ?? '');
    });
    expect(source).toContain(`decl:${LIB}#count 3`);
    expect(marks(out!.code)).toEqual(source.sort());
  });

  it('marks no binding of an entry whose declaration maps onto none where the source would mark it', () => {
    const { o } = originals(BUNDLE);
    const off = moved(BUNDLE, 'lib.ts', 1);
    const out = instrumentBuilt(
      off.code,
      `${ROOT}/${off.id}`,
      off.map,
      ROOT,
      o,
    );
    expect(out?.unmarked).toEqual([`count for decl:${LIB}#count`]);
    expect(marks(out!.code)).toEqual([]);
  });

  it('instruments a small spec bundle with source keys and a map onto the built text', () => {
    const { o, texts } = originals(SMALL);
    const id = `${ROOT}/${SMALL.id}`;
    const out = instrumentBuilt(SMALL.code, id, SMALL.map, ROOT, o)!;
    const lib = 'packages/two/src/lib/lib.ts';
    const spec = texts.get(SMALL.id)!;
    expect(
      [...out.code.matchAll(/__alibi_h\("([^"]+)"\)/g)].map((m) => m[1]),
    ).toEqual([
      `${lib}:${texts.get(lib)!.indexOf('function used')}`,
      `${lib}:${texts.get(lib)!.indexOf('() => 2')}`,
      `${SMALL.id}:${spec.indexOf('() => {\n  expect(used')}`,
      `${SMALL.id}:${spec.indexOf('() => {\n  expect(other')}`,
    ]);
    expect(out.lost).toEqual([]);
    expect((out.map as { sources: string[] }).sources).toEqual([id]);
  });

  it('leaves an entry an alibi transform returned be', () => {
    const { o } = originals(SMALL);
    const id = `${ROOT}/${SMALL.id}`;
    const out = instrumentBuilt(SMALL.code, id, SMALL.map, ROOT, o)!;
    expect(instrumentedBefore(id, out.code)).toBe(false);
    noteInstrumented(id, out);
    expect(instrumentedBefore(id, out.code)).toBe(true);
    expect(instrumentedBefore(id, SMALL.code)).toBe(false);
  });
});

const T_SPEC = 'packages/t2p/src/lib/forms.spec.ts';
const T_FORMS = 'packages/t2p/src/lib/forms.ts';
const T_DEF = 'packages/t2p/src/lib/def.ts';

/** The fixture with the one segment at built offset `at` sent to `offset` of map source `source`. */
function retarget(
  fixture: Fixture,
  at: number,
  source: string,
  offset: number,
): Fixture {
  const index = fixture.map.sources.indexOf(source);
  const text = fixture.map.sourcesContent![index]!;
  const line = text.slice(0, offset).split('\n').length - 1;
  const column = offset - (text.lastIndexOf('\n', offset - 1) + 1);
  const builtLine = fixture.code.slice(0, at).split('\n').length - 1;
  const builtColumn = at - (fixture.code.lastIndexOf('\n', at - 1) + 1);
  const lines = decode(fixture.map.mappings);
  const seg = lines[builtLine]?.find((s) => s[0] === builtColumn);
  if (seg === undefined) throw new Error(`no segment at ${at}`);
  lines[builtLine] = lines[builtLine]!.map((s) =>
    s === seg ? [builtColumn, index, line, column] : s,
  );
  return { ...fixture, map: { ...fixture.map, mappings: encode(lines) } };
}

function encode(lines: readonly (readonly number[])[][]): string {
  const B64 =
    'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const vlq = (v: number) => {
    let r = v < 0 ? (-v << 1) | 1 : v << 1;
    let out = '';
    do {
      let d = r & 31;
      r >>>= 5;
      if (r > 0) d |= 32;
      out += B64[d];
    } while (r > 0);
    return out;
  };
  const state = [0, 0, 0, 0, 0];
  return lines
    .map((line) => {
      state[0] = 0;
      return line
        .map((s) =>
          s
            .map((x, i) => {
              const d = x - state[i]!;
              state[i] = x;
              return vlq(d);
            })
            .join(''),
        )
        .join(',');
    })
    .join(';');
}

describe('built forms whose own start the map does not give', () => {
  const name = (fixture: Fixture, head: string) => {
    const { o } = originals(fixture);
    const f = fnAt(fixture.code, head);
    return bundleOf(fixture, o).name(f.fn, f.parent);
  };
  const source = (path: string) => originals(T2P).texts.get(path)!;

  it('names an exported function declaration whose mapping lands on its export keyword', () => {
    const forms = source(T_FORMS);
    const spec = source(T_SPEC);
    expect(name(T2P, 'async function settle')).toEqual({
      k: 'fn',
      key: `${T_FORMS}:${forms.indexOf('async function settle')}`,
    });
    expect(name(T2P, 'async function* gen')).toEqual({
      k: 'fn',
      key: `${T_FORMS}:${forms.indexOf('async function* gen')}`,
    });
    expect(name(T2P, 'async function local')).toEqual({
      k: 'fn',
      key: `${T_SPEC}:${spec.indexOf('async function local')}`,
    });
    expect(name(T2P, 'async function main')).toEqual({
      k: 'fn',
      key: `${T_DEF}:${source(T_DEF).indexOf('async function main')}`,
    });
    expect(name(T2P, 'async function inner')).toEqual({
      k: 'fn',
      key: `${T_FORMS}:${forms.indexOf('async function inner')}`,
    });
  });

  it('names an arrow called at once behind a pure-call comment by the arrow that comment maps onto', () => {
    const spec = source(T_SPEC);
    expect(name(T2P, '(r) => () => r + 1')).toEqual({
      k: 'fn',
      key: `${T_SPEC}:${spec.indexOf('(r: number) => () => r + 1')}`,
    });
    expect(name(T2P, '(r) => r + 3')).toEqual({
      k: 'fn',
      key: `${T_SPEC}:${spec.indexOf('(r: number) => r + 3')}`,
    });
  });

  it('takes no pure-call comment in front of a call whose callee is not an arrow', () => {
    expect(name(T2P, 'function(r) {\n  return () => r * 2')).toEqual({
      k: 'lost',
      key: `lost:${T_SPEC}@${T2P.code.indexOf('function(r) {\n  return () => r * 2')}`,
    });
  });

  it('takes no export keyword in front of anything but a function declaration, and only for a built function declaration', () => {
    const spec = source(T_SPEC);
    const at = T2P.code.indexOf('async function local');
    const onto = (statement: string) =>
      name(
        retarget(T2P, at, 'forms.spec.ts', spec.indexOf(statement)),
        'async function local',
      );
    for (const statement of [
      'export class Local',
      'export const exported',
      'export { plain as replain }',
    ])
      expect(onto(statement)).toEqual({
        k: 'lost',
        key: `lost:${T_SPEC}:${spec.indexOf(statement)}`,
      });
    expect(onto('export async function local')).toEqual({
      k: 'fn',
      key: `${T_SPEC}:${spec.indexOf('async function local')}`,
    });
    const arrow = T2P.code.indexOf('() => 9');
    const moved = retarget(
      T2P,
      arrow,
      'forms.spec.ts',
      spec.indexOf('export async function local'),
    );
    expect(name(moved, '() => 9')).toEqual({
      k: 'lost',
      key: `lost:${T_SPEC}:${spec.indexOf('export async function local')}`,
    });
  });

  it('keeps either form lost when its mapping is one column off', () => {
    const forms = source(T_FORMS);
    const spec = source(T_SPEC);
    const gen = forms.indexOf('export async function* gen');
    const shown = (by: number) =>
      name(moved(T2P, 'forms.ts', by), 'async function* gen');
    expect(shown(1)).toEqual({ k: 'lost', key: `lost:${T_FORMS}:${gen + 1}` });
    expect(shown(-1)).toEqual({ k: 'lost', key: `lost:${T_FORMS}:${gen - 1}` });
    const arrow = T2P.code.indexOf('(r) => () => r + 1');
    for (const by of [1, -1])
      expect(
        name(moved(T2P, 'forms.spec.ts', by), '(r) => () => r + 1'),
      ).toEqual({
        k: 'lost',
        key: `lost:${T_SPEC}@${arrow}`,
      });
    expect(spec[spec.indexOf('(r: number) => () => r + 1') - 1]).toBe('(');
  });
});

describe('the function esbuild makes of an enum or a namespace', () => {
  const name = (fixture: Fixture, head: string, nth = 0) => {
    const { o } = originals(fixture);
    let at = -1;
    for (let i = 0; i <= nth; i++) at = fixture.code.indexOf(head, at + 1);
    let found: { fn: Node; parent?: Node } | undefined;
    walk(parse('built.js', fixture.code)?.program, (n, parent) => {
      if (n['start'] === at && /Function/.test(n.type))
        found ??= { fn: n, parent };
    });
    if (found === undefined) throw new Error(`no function at ${head}`);
    return bundleOf(fixture, o).name(found.fn, found.parent);
  };
  const W = 'packages/p/src/';
  const text = (fixture: Fixture, file: string) =>
    originals(fixture).texts.get(`${W}${file}`)!;
  const fn = (fixture: Fixture, file: string, written: string) => ({
    k: 'fn',
    key: `${W}${file}:${text(fixture, file).indexOf(written)}`,
  });

  it.each([
    ['an exported enum, behind the pure-call comment', '(Color2) =>', 0],
    ['an enum not exported', '(Dir2) =>', 0],
    ['a string enum', '(S2) =>', 0],
    ['an enum with a computed member, with no pure-call comment', '(C2) =>', 0],
    ['an enum merged across two declarations: the first', '(M2) =>', 0],
    ['and the second', '(M2) =>', 1],
    ['a namespace that holds an enum', '(N12) =>', 0],
    ['the enum inside it, behind its line indentation', '(E2) =>', 0],
    ['an exported namespace', '(N22) =>', 0],
    ['a namespace with a dotted name: the outer one', '(A2) =>', 0],
    ['a nested namespace: the outer one', '(O2) =>', 0],
    ['and the inner one', '(I2) =>', 0],
    ['a namespace merged with a class', '(Q2) =>', 0],
    ['a namespace merged with a function', '(g2) =>', 0],
    ['a namespace that holds functions', '(H2) =>', 0],
    ['a namespace not exported', '(L2) =>', 0],
  ])('isolatedModules on, %s: no marker', (_, head, nth) => {
    expect(name(WRAPPED, head, nth)).toEqual({ k: 'none' });
  });

  it.each([
    ['an exported enum, onto its export statement', 'function(Color2)'],
    ['an enum not exported, onto the enum', 'function(Dir2)'],
    ['a string enum', 'function(S2)'],
    ['an enum with a computed member', 'function(C2)'],
    ['a namespace that holds an enum', 'function(N12)'],
    ['the enum inside it', 'function(E2)'],
    ['an exported namespace', 'function(N22)'],
    ['a nested namespace: the outer one', 'function(O2)'],
    ['and the inner one', 'function(I2)'],
    ['a namespace merged with a class', 'function(Q2)'],
    ['a namespace merged with a function', 'function(g2)'],
    ['a namespace not exported', 'function(L2)'],
  ])('isolatedModules off, %s: no marker', (_, head) => {
    expect(name(WRAPPED_TS, head)).toEqual({ k: 'none' });
  });

  it('a function written inside a namespace keeps its own marker', () => {
    for (const fixture of [WRAPPED, WRAPPED_TS]) {
      expect(name(fixture, 'function a()')).toEqual(
        fn(fixture, 'namespace-functions.ts', 'function a()'),
      );
      expect(name(fixture, '() => 2')).toEqual(
        fn(fixture, 'namespace-functions.ts', '() => 2'),
      );
      expect(name(fixture, 'function c()')).toEqual(
        fn(fixture, 'namespace-functions.ts', 'function c()'),
      );
      expect(name(fixture, 'function f()')).toEqual(
        fn(fixture, 'namespace-exported.ts', 'function f()'),
      );
    }
  });

  it('the inner part of a dotted namespace name maps onto no declaration: lost', () => {
    const dotted = text(WRAPPED, 'namespace-dotted.ts');
    expect(name(WRAPPED, '(B2) =>')).toEqual({
      k: 'lost',
      key: `lost:${WRAPPED.id}@${WRAPPED.code.indexOf('(B2) =>')}`,
    });
    expect(name(WRAPPED_TS, 'function(B2)')).toEqual({
      k: 'lost',
      key: `lost:${W}namespace-dotted.ts:${dotted.indexOf('B {')}`,
    });
  });

  it('every form moved one column on or back is lost', () => {
    for (const [fixture, file, head] of [
      [WRAPPED, 'enum-exported.ts', '(Color2) =>'],
      [WRAPPED, 'computed-enum.ts', '(C2) =>'],
      [WRAPPED, 'namespace-exported.ts', '(N22) =>'],
      [WRAPPED, 'namespace-nested.ts', '(I2) =>'],
      [WRAPPED_TS, 'enum-exported.ts', 'function(Color2)'],
      [WRAPPED_TS, 'enum-local.ts', 'function(Dir2)'],
      [WRAPPED_TS, 'namespace-nested.ts', 'function(I2)'],
    ] as const)
      for (const by of [1, -1])
        expect([head, by, name(moved(fixture, file, by), head).k]).toEqual([
          head,
          by,
          'lost',
        ]);
  });

  it('a built function that is not the callee of a call, mapped onto an enum, is lost; so is one mapped onto an export of no enum', () => {
    const src = text(WRAPPED, 'namespace-functions.ts');
    const arrow = WRAPPED.code.indexOf('() => 2');
    const onto = retarget(
      WRAPPED,
      arrow,
      'namespace-functions.ts',
      src.indexOf('namespace H'),
    );
    expect(name(onto, '() => 2')).toEqual({
      k: 'lost',
      key: `lost:${W}namespace-functions.ts:${src.indexOf('namespace H')}`,
    });
    const ts = text(WRAPPED_TS, 'namespace-functions.ts');
    const at = WRAPPED_TS.code.indexOf('function(H2)');
    const statement = ts.indexOf('export const b');
    expect(
      name(
        retarget(WRAPPED_TS, at, 'namespace-functions.ts', statement),
        'function(H2)',
      ),
    ).toEqual({
      k: 'lost',
      key: `lost:${W}namespace-functions.ts:${statement}`,
    });
    const arrowTs = WRAPPED.code.indexOf('(N22) =>');
    const exported = text(WRAPPED, 'namespace-exported.ts').indexOf(
      'export namespace',
    );
    expect(
      name(
        retarget(WRAPPED, arrowTs, 'namespace-exported.ts', exported),
        '(N22) =>',
      ),
    ).toEqual({
      k: 'lost',
      key: `lost:${W}namespace-exported.ts:${exported}`,
    });
  });
});

describe('a built entry kept with its marks', () => {
  const ID = `${ROOT}/${BUNDLE.id}`;
  const facts = (b: Built | undefined) =>
    b && JSON.stringify([b.code, b.map, b.lost, b.unmarked]);
  const memory = () => {
    const kept = new Map<string, KeptBuilt>();
    const counts = { reads: 0, writes: 0 };
    const keeper: Keeper = {
      transformed: (id) => {
        counts.reads++;
        return kept.get(id);
      },
      writeTransformed: (id, k) => {
        counts.writes++;
        kept.set(id, JSON.parse(JSON.stringify(k)) as KeptBuilt);
      },
    };
    return { kept, keeper, counts };
  };

  it('serves an unchanged entry again without parsing it: the same code, map and facts, also through the store', () => {
    const { o } = originals(BUNDLE);
    const { keeper, counts } = memory();
    const kept = (k: Keeper) =>
      instrumentKept(BUNDLE.code, ID, BUNDLE.map, ROOT, o, 'v', k);
    const fresh = facts(instrumentBuilt(BUNDLE.code, ID, BUNDLE.map, ROOT, o));
    const at = parses(ID);
    const made = kept(keeper);
    const again = kept(keeper);
    expect(parses(ID) - at).toBe(1);
    expect(counts).toEqual({ reads: 2, writes: 1 });
    expect(facts(made)).toBe(fresh);
    expect(facts(again)).toBe(fresh);
    const dir = mkdtempSync(join(tmpdir(), 'alibi-kept-'));
    kept(keptIn(new Store(dir, 'p').addon('angular')));
    const read = kept(keptIn(new Store(dir, 'p').addon('angular')));
    expect(parses(ID) - at).toBe(2);
    expect(facts(read)).toBe(fresh);
    expect(made?.lost.length).toBeGreaterThan(0);
  });

  it('makes the entry again when any one thing it was made from changes: its code, its map, the version, its id, an answer of the tree', () => {
    const { o, texts } = originals(BUNDLE);
    const lib = texts.get(LIB)!;
    const bump = `${LIB}:${lib.indexOf('function bump')}`;
    const changed: [string, Partial<Fixture>, string, Originals][] = [
      ['code', { code: `${BUNDLE.code}\n` }, 'v', o],
      ['map', { map: { ...BUNDLE.map, sourceRoot: '' } }, 'v', o],
      ['version', {}, 'v2', o],
      ['id', { id: BUNDLE.id.replace('b.spec', 'b2.spec') }, 'v', o],
      [
        'a name that became watched',
        {},
        'v',
        {
          ...o,
          watchedKey: (p, n) =>
            p === LIB && n === 'inc' ? `decl:${LIB}#inc` : o.watchedKey(p, n),
        },
      ],
      [
        'a unit that moved',
        {},
        'v',
        { ...o, fn: (k) => k !== bump && o.fn(k) },
      ],
      [
        'a source text',
        {},
        'v',
        { ...o, text: (p) => (p === LIB ? `${lib} ` : o.text(p)) },
      ],
    ];
    for (const [what, edit, version, tree] of changed) {
      const { kept, keeper } = memory();
      instrumentKept(BUNDLE.code, ID, BUNDLE.map, ROOT, o, 'v', keeper);
      const f = { ...BUNDLE, ...edit };
      const id = `${ROOT}/${f.id}`;
      if (id !== ID) kept.set(id, kept.get(ID)!);
      const at = parses(id);
      const got = instrumentKept(
        f.code,
        id,
        f.map,
        ROOT,
        tree,
        version,
        keeper,
      );
      expect([what, parses(id) - at]).toEqual([what, 1]);
      expect([what, facts(got)]).toEqual([
        what,
        facts(instrumentBuilt(f.code, id, f.map, ROOT, tree)),
      ]);
      const still = parses(id);
      instrumentKept(f.code, id, f.map, ROOT, tree, version, keeper);
      expect([what, parses(id) - still]).toEqual([what, 0]);
    }
  });

  it('keeps the outputs an entry imports by their ids in the folder the outputs are served in', () => {
    const { o } = originals(T2P);
    const { kept, keeper } = memory();
    const id = `${ROOT}/${T2P.id}`;
    expect(T2P.code).toContain('import "./chunk-CGZBV6BD.js";');
    instrumentKept(T2P.code, id, T2P.map, ROOT, o, 'v', keeper, ROOT);
    expect(kept.get(id)?.imports).toEqual([`${ROOT}/chunk-CGZBV6BD.js`]);
  });

  it('reads a kept entry that is cut short, unreadable or of another shape as none, and makes it again', () => {
    const { o } = originals(BUNDLE);
    const dir = mkdtempSync(join(tmpdir(), 'alibi-kept-'));
    const store = () => keptIn(new Store(dir, 'p').addon('angular'));
    const fresh = facts(instrumentBuilt(BUNDLE.code, ID, BUNDLE.map, ROOT, o));
    instrumentKept(BUNDLE.code, ID, BUNDLE.map, ROOT, o, 'v', store());
    const path = keptPath(dir, 'p', ID);
    const good = readFileSync(path, 'utf8');
    const held = JSON.parse(good) as Record<string, unknown>;
    const text = JSON.parse(held['text'] as string) as Record<string, unknown>;
    const inText = (edit: Record<string, unknown>) =>
      JSON.stringify({ ...held, text: JSON.stringify({ ...text, ...edit }) });
    for (const bad of [
      good.slice(0, good.length >> 1),
      '',
      '{',
      inText({ asked: [['fn']] }),
      inText({ map: '{"version":' }),
      JSON.stringify({ ...held, id: '/w/other.spec.ts' }),
    ]) {
      writeFileSync(path, bad);
      const at = parses(ID);
      const got = instrumentKept(
        BUNDLE.code,
        ID,
        BUNDLE.map,
        ROOT,
        o,
        'v',
        store(),
      );
      expect(parses(ID) - at).toBe(1);
      expect(facts(got)).toBe(fresh);
      expect(readFileSync(path, 'utf8')).toBe(good);
    }
  });
});

// Built by `@nx/angular:unit-test` (splitting off) in a scratch copy, with their source maps as the builder handed them to the transform.
const BUNDLE = {
  id: 'packages/one/src/lib/b.spec.ts',
  code: 'var __defProp = Object.defineProperty;\nvar __getOwnPropNames = Object.getOwnPropertyNames;\nvar __esm = (fn, res, err) => function __init() {\n  if (err) throw err[0];\n  try {\n    return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;\n  } catch (e) {\n    throw err = [e], e;\n  }\n};\nvar __export = (target, all) => {\n  for (var name in all)\n    __defProp(target, name, { get: all[name], enumerable: true });\n};\n\n// packages/one/src/lib/lazy.ts\nvar lazy_exports = {};\n__export(lazy_exports, {\n  later: () => later\n});\nfunction later() {\n  return "later";\n}\nvar init_lazy = __esm({\n  "packages/one/src/lib/lazy.ts"() {\n  }\n});\n\n// packages/one/src/lib/b.spec.ts\nimport { TestBed } from "@angular/core/testing";\n\n// packages/one/src/lib/lib.ts\nvar count = 0;\nfunction bump() {\n  count++;\n}\nvar inc = (n) => n + 1;\nvar Calc = class {\n  add(a, b) {\n    return a + b;\n  }\n};\n\n// packages/one/src/lib/cmp.ts\nimport { Component } from "@angular/core";\nimport * as i0 from "@angular/core";\nvar Cmp = class _Cmp {\n  n = 0;\n  hit() {\n    this.n++;\n  }\n  static \\u0275fac = function Cmp_Factory(__ngFactoryType__) {\n    return new (__ngFactoryType__ || _Cmp)();\n  };\n  static \\u0275cmp = i0.\\u0275\\u0275defineComponent({ type: _Cmp, selectors: [["mm-cmp"]], hostVars: 2, hostBindings: function Cmp_HostBindings(rf, ctx) {\n    if (rf & 2) {\n      i0.\\u0275\\u0275classProp("on", ctx.n > 0);\n    }\n  }, decls: 2, vars: 1, consts: [[3, "click"]], template: function Cmp_Template(rf, ctx) {\n    if (rf & 1) {\n      i0.\\u0275\\u0275domElementStart(0, "b", 0);\n      i0.\\u0275\\u0275domListener("click", function Cmp_Template_b_click_0_listener() {\n        return ctx.hit();\n      });\n      i0.\\u0275\\u0275text(1);\n      i0.\\u0275\\u0275domElementEnd();\n    }\n    if (rf & 2) {\n      i0.\\u0275\\u0275advance();\n      i0.\\u0275\\u0275textInterpolate(ctx.n);\n    }\n  }, encapsulation: 2 });\n};\n(() => {\n  (typeof ngDevMode === "undefined" || ngDevMode) && i0.\\u0275setClassMetadata(Cmp, [{\n    type: Component,\n    args: [{\n      selector: "mm-cmp",\n      template: `<b (click)="hit()">{{ n }}</b>`,\n      host: { "[class.on]": "n > 0" }\n    }]\n  }], null, null);\n})();\n(() => {\n  (typeof ngDevMode === "undefined" || ngDevMode) && i0.\\u0275setClassDebugInfo(Cmp, { className: "Cmp", filePath: "packages/one/src/lib/cmp.ts", lineNumber: 8 });\n})();\n\n// packages/one/src/lib/b.spec.ts\ndescribe("b", () => {\n  it("counts", () => {\n    bump();\n    expect(inc(count) + new Calc().add(1, 2)).toBe(5);\n  });\n  it("clicks", () => {\n    const f = TestBed.createComponent(Cmp);\n    f.detectChanges();\n    f.nativeElement.querySelector("b").click();\n    expect(f.componentInstance.n).toBe(1);\n  });\n  it("loads", async () => {\n    expect((await Promise.resolve().then(() => (init_lazy(), lazy_exports))).later()).toBe("later");\n  });\n});\n//# debugId=a330cd75-b30e-557f-bd9d-f15802343343\n//# sourceMappingURL=spec-lib-b.js.map\n',
  map: {
    version: 3,
    sources: ['lazy.ts', 'b.spec.ts', 'lib.ts', 'cmp.ts'],
    sourcesContent: [
      "export function later() {\n  return 'later';\n}\n",
      "import { TestBed } from '@angular/core/testing';\nimport { bump, Calc, count, inc } from './lib';\nimport { Cmp } from './cmp';\n\ndescribe('b', () => {\n  it('counts', () => {\n    bump();\n    expect(inc(count) + new Calc().add(1, 2)).toBe(5);\n  });\n  it('clicks', () => {\n    const f = TestBed.createComponent(Cmp);\n    f.detectChanges();\n    (f.nativeElement.querySelector('b') as HTMLElement).click();\n    expect(f.componentInstance.n).toBe(1);\n  });\n  it('loads', async () => {\n    expect((await import('./lazy')).later()).toBe('later');\n  });\n});\n",
      'export let count = 0;\nexport function bump() {\n  count++;\n}\nexport const inc = (n: number) => n + 1;\nexport class Calc {\n  add(a: number, b: number) {\n    return a + b;\n  }\n}\n',
      "import { Component } from '@angular/core';\n\n@Component({\n  selector: 'mm-cmp',\n  template: `<b (click)=\"hit()\">{{ n }}</b>`,\n  host: { '[class.on]': 'n > 0' },\n})\nexport class Cmp {\n  n = 0;\n  hit() {\n    this.n++;\n  }\n}\n",
    ],
    mappings:
      ';;;;;;;;;;;;;;;;AAAA;AAAA;AAAA;AAAA;AAAO,SAAS,QAAQ;AACtB,SAAO;AACT;AAFA;AAAA;AAAA;AAAA;;;ACAA,SAAS,eAAe;;;ACAjB,IAAI,QAAQ;AACZ,SAAS,OAAO;AACrB;AACF;AACO,IAAM,MAAM,CAAC,MAAc,IAAI;AAC/B,IAAM,OAAN,MAAW;AAAA,EAChB,IAAI,GAAW,GAAW;AACxB,WAAO,IAAI;AAAA,EACb;AACF;;;ACTA,SAAS,iBAAiB;;AAOpB,IAAO,MAAP,MAAO,KAAG;EACd,IAAI;EACJ,MAAG;AACD,SAAK;EACP;;qCAJW,MAAG;EAAA;4DAAH,MAAG,WAAA,CAAA,CAAA,QAAA,CAAA,GAAA,UAAA,GAAA,cAAA,SAAA,iBAAA,IAAA,KAAA;AAAA,QAAA,KAAA,GAAA;AAAH,MAAA,yBAAA,MAAA,IAAA,IAAI,CAAC;;;;AAHL,MAAA,+BAAA,GAAA,KAAA,CAAA;AAAG,MAAA,2BAAA,SAAA,SAAA,kCAAA;AAAA,eAAS,IAAA,IAAA;MAAK,CAAA;AAAE,MAAA,oBAAA,CAAA;AAAO,MAAA,6BAAA;;;AAAP,MAAA,uBAAA;AAAA,MAAA,+BAAA,IAAA,CAAA;;;;;+EAGnB,KAAG,CAAA;UALf;WAAU;MACT,UAAU;MACV,UAAU;MACV,MAAM,EAAE,cAAc,QAAO;KAC9B;;;;gFACY,KAAG,EAAA,WAAA,OAAA,UAAA,+BAAA,YAAA,EAAA,CAAA;AAAA,GAAA;;;AFHhB,SAAS,KAAK,MAAM;AAClB,KAAG,UAAU,MAAM;AACjB,SAAK;AACL,WAAO,IAAI,KAAK,IAAI,IAAI,KAAK,EAAE,IAAI,GAAG,CAAC,CAAC,EAAE,KAAK,CAAC;AAAA,EAClD,CAAC;AACD,KAAG,UAAU,MAAM;AACjB,UAAM,IAAI,QAAQ,gBAAgB,GAAG;AACrC,MAAE,cAAc;AAChB,IAAC,EAAE,cAAc,cAAc,GAAG,EAAkB,MAAM;AAC1D,WAAO,EAAE,kBAAkB,CAAC,EAAE,KAAK,CAAC;AAAA,EACtC,CAAC;AACD,KAAG,SAAS,YAAY;AACtB,YAAQ,MAAM,2DAAkB,MAAM,CAAC,EAAE,KAAK,OAAO;AAAA,EACvD,CAAC;AACH,CAAC;',
    names: [],
  },
};
const SMALL = {
  id: 'packages/two/src/lib/c.spec.ts',
  code: '// packages/two/src/lib/c.spec.ts\nimport { expect, it } from "vitest";\n\n// packages/two/src/lib/lib.ts\nfunction used() {\n  return 1;\n}\nvar other = () => 2;\n\n// packages/two/src/lib/c.spec.ts\nit("one", () => {\n  expect(used()).toBe(1);\n});\nit("two", () => {\n  expect(other()).toBe(2);\n});\n//# debugId=dc80dd2a-6256-534e-8464-9ac9e69da8f0\n//# sourceMappingURL=spec-lib-c.js.map\n',
  map: {
    version: 3,
    sources: ['c.spec.ts', 'lib.ts'],
    sourcesContent: [
      "import { expect, it } from 'vitest';\nimport { other, used } from './lib';\n\nit('one', () => {\n  expect(used()).toBe(1);\n});\nit('two', () => {\n  expect(other()).toBe(2);\n});\n",
      'export function used() {\n  return 1;\n}\nexport const other = () => 2;\n',
    ],
    mappings:
      ';AAAA,SAAS,QAAQ,UAAU;;;ACApB,SAAS,OAAO;AACrB,SAAO;AACT;AACO,IAAM,QAAQ,MAAM;;;ADA3B,GAAG,OAAO,MAAM;AACd,SAAO,KAAK,CAAC,EAAE,KAAK,CAAC;AACvB,CAAC;AACD,GAAG,OAAO,MAAM;AACd,SAAO,MAAM,CAAC,EAAE,KAAK,CAAC;AACxB,CAAC;',
    names: [],
  },
};
const HELPERS = {
  id: 'chunk-CGZBV6BD.js',
  code: 'var __create = Object.create;\nvar __defProp = Object.defineProperty;\nvar __getOwnPropDesc = Object.getOwnPropertyDescriptor;\nvar __knownSymbol = (name, symbol) => (symbol = Symbol[name]) ? symbol : /* @__PURE__ */ Symbol.for("Symbol." + name);\nvar __typeError = (msg) => {\n  throw TypeError(msg);\n};\nvar __defNormalProp = (obj, key, value) => key in obj ? __defProp(obj, key, { enumerable: true, configurable: true, writable: true, value }) : obj[key] = value;\nvar __name = (target, value) => __defProp(target, "name", { value, configurable: true });\nvar __decoratorStart = (base) => [, , , __create(base?.[__knownSymbol("metadata")] ?? null)];\nvar __decoratorStrings = ["class", "method", "getter", "setter", "accessor", "field", "value", "get", "set"];\nvar __expectFn = (fn) => fn !== void 0 && typeof fn !== "function" ? __typeError("Function expected") : fn;\nvar __decoratorContext = (kind, name, done, metadata, fns) => ({ kind: __decoratorStrings[kind], name, metadata, addInitializer: (fn) => done._ ? __typeError("Already initialized") : fns.push(__expectFn(fn || null)) });\nvar __decoratorMetadata = (array, target) => __defNormalProp(target, __knownSymbol("metadata"), array[3]);\nvar __runInitializers = (array, flags, self, value) => {\n  for (var i = 0, fns = array[flags >> 1], n = fns && fns.length; i < n; i++) flags & 1 ? fns[i].call(self) : value = fns[i].call(self, value);\n  return value;\n};\nvar __decorateElement = (array, flags, name, decorators, target, extra) => {\n  var fn, it, done, ctx, access, k = flags & 7, s = !!(flags & 8), p = !!(flags & 16);\n  var j = k > 3 ? array.length + 1 : k ? s ? 1 : 2 : 0, key = __decoratorStrings[k + 5];\n  var initializers = k > 3 && (array[j - 1] = []), extraInitializers = array[j] || (array[j] = []);\n  var desc = k && (!p && !s && (target = target.prototype), k < 5 && (k > 3 || !p) && __getOwnPropDesc(k < 4 ? target : { get [name]() {\n    return __privateGet(this, extra);\n  }, set [name](x) {\n    return __privateSet(this, extra, x);\n  } }, name));\n  k ? p && k < 4 && __name(extra, (k > 2 ? "set " : k > 1 ? "get " : "") + name) : __name(target, name);\n  for (var i = decorators.length - 1; i >= 0; i--) {\n    ctx = __decoratorContext(k, name, done = {}, array[3], extraInitializers);\n    if (k) {\n      ctx.static = s, ctx.private = p, access = ctx.access = { has: p ? (x) => __privateIn(target, x) : (x) => name in x };\n      if (k ^ 3) access.get = p ? (x) => (k ^ 1 ? __privateGet : __privateMethod)(x, target, k ^ 4 ? extra : desc.get) : (x) => x[name];\n      if (k > 2) access.set = p ? (x, y) => __privateSet(x, target, y, k ^ 4 ? extra : desc.set) : (x, y) => x[name] = y;\n    }\n    it = (0, decorators[i])(k ? k < 4 ? p ? extra : desc[key] : k > 4 ? void 0 : { get: desc.get, set: desc.set } : target, ctx), done._ = 1;\n    if (k ^ 4 || it === void 0) __expectFn(it) && (k > 4 ? initializers.unshift(it) : k ? p ? extra = it : desc[key] = it : target = it);\n    else if (typeof it !== "object" || it === null) __typeError("Object expected");\n    else __expectFn(fn = it.get) && (desc.get = fn), __expectFn(fn = it.set) && (desc.set = fn), __expectFn(fn = it.init) && initializers.unshift(fn);\n  }\n  return k || __decoratorMetadata(array, target), desc && __defProp(target, name, desc), p ? k ^ 4 ? extra : desc : target;\n};\nvar __accessCheck = (obj, member, msg) => member.has(obj) || __typeError("Cannot " + msg);\nvar __privateIn = (member, obj) => Object(obj) !== obj ? __typeError(\'Cannot use the "in" operator on this value\') : member.has(obj);\nvar __privateGet = (obj, member, getter) => (__accessCheck(obj, member, "read from private field"), getter ? getter.call(obj) : member.get(obj));\nvar __privateSet = (obj, member, value, setter) => (__accessCheck(obj, member, "write to private field"), setter ? setter.call(obj, value) : member.set(obj, value), value);\nvar __privateMethod = (obj, member, method) => (__accessCheck(obj, member, "access private method"), method);\n\nexport {\n  __decoratorStart,\n  __runInitializers,\n  __decorateElement\n};\n//# debugId=63937638-d6a4-59b6-8ed2-3b91ede6aecb\n//# sourceMappingURL=chunk-CGZBV6BD.js.map\n',
  map: { version: 3, sources: ['virtual:builder'], mappings: '', names: [] },
};
// What @jridgewell/trace-mapping 0.3.31 `decodedMappings` answers for these maps.
const DECODED_BUNDLE = [
  [],
  [],
  [],
  [],
  [],
  [],
  [],
  [],
  [],
  [],
  [],
  [],
  [],
  [],
  [],
  [],
  [[0, 0, 0, 0]],
  [[0, 0, 0, 0]],
  [[0, 0, 0, 0]],
  [[0, 0, 0, 0]],
  [
    [0, 0, 0, 7],
    [9, 0, 0, 16],
    [17, 0, 0, 24],
  ],
  [
    [0, 0, 1, 2],
    [9, 0, 1, 9],
  ],
  [[0, 0, 2, 0]],
  [[0, 0, 0, 0]],
  [[0, 0, 0, 0]],
  [[0, 0, 0, 0]],
  [[0, 0, 0, 0]],
  [],
  [],
  [
    [0, 1, 0, 0],
    [9, 1, 0, 9],
    [24, 1, 0, 24],
  ],
  [],
  [],
  [
    [0, 2, 0, 7],
    [4, 2, 0, 11],
    [12, 2, 0, 19],
  ],
  [
    [0, 2, 1, 7],
    [9, 2, 1, 16],
    [16, 2, 1, 23],
  ],
  [[0, 2, 2, 2]],
  [[0, 2, 3, 0]],
  [
    [0, 2, 4, 7],
    [4, 2, 4, 13],
    [10, 2, 4, 19],
    [11, 2, 4, 20],
    [17, 2, 4, 34],
    [21, 2, 4, 38],
  ],
  [
    [0, 2, 5, 7],
    [4, 2, 5, 13],
    [11, 2, 5, 7],
    [17, 2, 5, 18],
  ],
  [
    [0, 2, 5, 18],
    [2, 2, 6, 2],
    [6, 2, 6, 6],
    [9, 2, 6, 17],
    [12, 2, 6, 28],
  ],
  [
    [0, 2, 7, 4],
    [11, 2, 7, 11],
    [15, 2, 7, 15],
  ],
  [
    [0, 2, 7, 15],
    [2, 2, 8, 2],
  ],
  [[0, 2, 9, 0]],
  [],
  [],
  [
    [0, 3, 0, 0],
    [9, 3, 0, 9],
    [26, 3, 0, 26],
  ],
  [],
  [
    [0, 3, 7, 6],
    [4, 3, 7, 13],
    [10, 3, 7, 6],
    [16, 3, 7, 13],
    [21, 3, 7, 16],
  ],
  [
    [2, 3, 8, 2],
    [6, 3, 8, 6],
  ],
  [
    [2, 3, 9, 2],
    [8, 3, 9, 5],
  ],
  [
    [0, 3, 10, 4],
    [9, 3, 10, 9],
  ],
  [[2, 3, 11, 2]],
  [],
  [
    [37, 3, 7, 13],
    [43, 3, 7, 16],
  ],
  [[2, 3, 7, 16]],
  [
    [60, 3, 7, 13],
    [66, 3, 7, 16],
    [77, 3, 7, 16],
    [78, 3, 7, 16],
    [79, 3, 7, 16],
    [87, 3, 7, 16],
    [88, 3, 7, 16],
    [91, 3, 7, 16],
    [101, 3, 7, 16],
    [104, 3, 7, 16],
    [118, 3, 7, 16],
    [127, 3, 7, 16],
    [144, 3, 7, 16],
    [148, 3, 7, 16],
    [153, 3, 7, 16],
  ],
  [
    [0, 3, 7, 16],
    [8, 3, 7, 16],
    [13, 3, 7, 16],
    [16, 3, 7, 16],
  ],
  [
    [0, 3, 7, 13],
    [6, 3, 7, 13],
    [31, 3, 7, 13],
    [37, 3, 7, 13],
    [41, 3, 7, 13],
    [45, 3, 7, 17],
    [46, 3, 7, 18],
  ],
  [],
  [],
  [],
  [
    [0, 3, 4, 13],
    [6, 3, 4, 13],
    [37, 3, 4, 13],
    [40, 3, 4, 13],
    [45, 3, 4, 13],
    [46, 3, 4, 13],
  ],
  [
    [0, 3, 4, 16],
    [6, 3, 4, 16],
    [33, 3, 4, 16],
    [42, 3, 4, 16],
    [51, 3, 4, 16],
    [85, 3, 4, 16],
  ],
  [
    [0, 3, 4, 16],
    [15, 3, 4, 25],
    [19, 3, 4, 25],
    [23, 3, 4, 25],
  ],
  [
    [6, 3, 4, 30],
    [7, 3, 4, 30],
  ],
  [
    [0, 3, 4, 32],
    [6, 3, 4, 32],
    [26, 3, 4, 32],
    [27, 3, 4, 32],
  ],
  [
    [0, 3, 4, 39],
    [6, 3, 4, 39],
    [35, 3, 4, 39],
  ],
  [],
  [],
  [
    [0, 3, 4, 32],
    [6, 3, 4, 32],
    [29, 3, 4, 32],
  ],
  [
    [0, 3, 4, 32],
    [6, 3, 4, 32],
    [37, 3, 4, 32],
    [41, 3, 4, 32],
    [42, 3, 4, 32],
  ],
  [],
  [],
  [],
  [],
  [
    [79, 3, 7, 13],
    [84, 3, 7, 16],
    [85, 3, 7, 16],
  ],
  [[10, 3, 2, 1]],
  [[11, 3, 2, 11]],
  [
    [6, 3, 3, 2],
    [16, 3, 3, 12],
  ],
  [
    [6, 3, 4, 2],
    [16, 3, 4, 12],
  ],
  [
    [6, 3, 5, 2],
    [12, 3, 5, 8],
    [14, 3, 5, 10],
    [28, 3, 5, 24],
    [36, 3, 5, 31],
  ],
  [[5, 3, 6, 1]],
  [],
  [],
  [],
  [
    [80, 3, 7, 13],
    [85, 3, 7, 16],
    [87, 3, 7, 16],
    [98, 3, 7, 16],
    [105, 3, 7, 16],
    [115, 3, 7, 16],
    [146, 3, 7, 16],
    [158, 3, 7, 16],
    [160, 3, 7, 16],
    [161, 3, 7, 16],
  ],
  [
    [0, 3, 7, 16],
    [3, 3, 7, 16],
  ],
  [],
  [],
  [
    [0, 1, 4, 0],
    [9, 1, 4, 9],
    [14, 1, 4, 14],
    [20, 1, 4, 20],
  ],
  [
    [0, 1, 5, 2],
    [5, 1, 5, 5],
    [15, 1, 5, 15],
    [21, 1, 5, 21],
  ],
  [
    [0, 1, 6, 4],
    [9, 1, 6, 9],
  ],
  [
    [0, 1, 7, 4],
    [11, 1, 7, 11],
    [15, 1, 7, 15],
    [20, 1, 7, 20],
    [24, 1, 7, 24],
    [28, 1, 7, 28],
    [33, 1, 7, 33],
    [35, 1, 7, 35],
    [39, 1, 7, 39],
    [42, 1, 7, 42],
    [43, 1, 7, 43],
    [44, 1, 7, 44],
    [46, 1, 7, 46],
    [51, 1, 7, 51],
    [52, 1, 7, 52],
  ],
  [
    [0, 1, 7, 52],
    [2, 1, 8, 2],
    [3, 1, 8, 3],
  ],
  [
    [0, 1, 9, 2],
    [5, 1, 9, 5],
    [15, 1, 9, 15],
    [21, 1, 9, 21],
  ],
  [
    [0, 1, 10, 4],
    [10, 1, 10, 10],
    [14, 1, 10, 14],
    [22, 1, 10, 22],
    [38, 1, 10, 38],
    [41, 1, 10, 41],
  ],
  [
    [0, 1, 11, 4],
    [6, 1, 11, 6],
    [20, 1, 11, 20],
  ],
  [
    [0, 1, 12, 4],
    [4, 1, 12, 5],
    [6, 1, 12, 7],
    [20, 1, 12, 21],
    [34, 1, 12, 35],
    [37, 1, 12, 38],
    [39, 1, 12, 56],
    [45, 1, 12, 62],
  ],
  [
    [0, 1, 13, 4],
    [11, 1, 13, 11],
    [13, 1, 13, 13],
    [31, 1, 13, 31],
    [32, 1, 13, 32],
    [34, 1, 13, 34],
    [39, 1, 13, 39],
    [40, 1, 13, 40],
  ],
  [
    [0, 1, 13, 40],
    [2, 1, 14, 2],
    [3, 1, 14, 3],
  ],
  [
    [0, 1, 15, 2],
    [5, 1, 15, 5],
    [14, 1, 15, 14],
    [26, 1, 15, 26],
  ],
  [
    [0, 1, 16, 4],
    [12, 1, 16, 12],
    [18, 1, 16, 18],
    [77, 1, 16, 36],
    [83, 1, 16, 42],
    [84, 1, 16, 43],
    [86, 1, 16, 45],
    [91, 1, 16, 50],
    [98, 1, 16, 57],
  ],
  [
    [0, 1, 16, 57],
    [2, 1, 17, 2],
    [3, 1, 17, 3],
  ],
  [
    [0, 1, 18, 0],
    [1, 1, 18, 1],
  ],
  [],
];
const DECODED_SMALL = [
  [],
  [
    [0, 0, 0, 0],
    [9, 0, 0, 9],
    [17, 0, 0, 17],
    [27, 0, 0, 27],
  ],
  [],
  [],
  [
    [0, 1, 0, 7],
    [9, 1, 0, 16],
    [16, 1, 0, 23],
  ],
  [
    [0, 1, 1, 2],
    [9, 1, 1, 9],
  ],
  [[0, 1, 2, 0]],
  [
    [0, 1, 3, 7],
    [4, 1, 3, 13],
    [12, 1, 3, 21],
    [18, 1, 3, 27],
  ],
  [],
  [],
  [
    [0, 0, 3, 0],
    [3, 0, 3, 3],
    [10, 0, 3, 10],
    [16, 0, 3, 16],
  ],
  [
    [0, 0, 4, 2],
    [9, 0, 4, 9],
    [14, 0, 4, 14],
    [15, 0, 4, 15],
    [17, 0, 4, 17],
    [22, 0, 4, 22],
    [23, 0, 4, 23],
  ],
  [
    [0, 0, 5, 0],
    [1, 0, 5, 1],
  ],
  [
    [0, 0, 6, 0],
    [3, 0, 6, 3],
    [10, 0, 6, 10],
    [16, 0, 6, 16],
  ],
  [
    [0, 0, 7, 2],
    [9, 0, 7, 9],
    [15, 0, 7, 15],
    [16, 0, 7, 16],
    [18, 0, 7, 18],
    [23, 0, 7, 23],
    [24, 0, 7, 24],
  ],
  [
    [0, 0, 8, 0],
    [1, 0, 8, 1],
  ],
  [],
];

// Built by `@nx/angular:unit-test` (splitting on) in a scratch copy, as the builder handed it to the transform.
const T2P = {
  id: 'packages/t2p/src/lib/forms.spec.ts',
  code: 'import "./chunk-CGZBV6BD.js";\n\n// packages/t2p/src/lib/forms.spec.ts\nimport { describe, expect, it } from "vitest";\n\n// packages/t2p/src/lib/def.ts\nasync function main() {\n  return 5;\n}\n\n// packages/t2p/src/lib/forms.ts\nasync function settle(rounds = 4) {\n  for (let i = 0; i < rounds; i++) await Promise.resolve();\n  return rounds;\n}\nvar Box = class {\n  async load() {\n    return 1;\n  }\n};\nvar later = async () => 2;\nasync function* gen() {\n  yield 1;\n}\nfunction plain() {\n  return 3;\n}\nasync function inner() {\n  return 4;\n}\nvar viaInner = () => inner();\n\n// packages/t2p/src/lib/forms.spec.ts\nvar Local = class {\n  n = 1;\n};\nvar exported = () => 9;\nasync function local(n) {\n  return n + 1;\n}\nvar once = /* @__PURE__ */ ((r) => () => r + 1)(1);\nvar twice = /* @__PURE__ */ (function(r) {\n  return () => r * 2;\n})(2);\nvar named = ((r) => r + 3)(plain());\ndescribe("forms", () => {\n  it("settles", async () => {\n    expect(await settle(2)).toBe(2);\n  });\n  it("loads", async () => {\n    expect(await new Box().load()).toBe(1);\n    expect(await later()).toBe(2);\n    expect(await viaInner()).toBe(4);\n    expect(await main()).toBe(5);\n  });\n  it("yields", async () => {\n    const got = [];\n    for await (const v of gen()) got.push(v);\n    expect(got).toEqual([1]);\n  });\n  it("calls at once", async () => {\n    expect(once()).toBe(2);\n    expect(twice()).toBe(4);\n    expect(named).toBe(6);\n    expect(await local(1)).toBe(2);\n    expect(await (async () => 7)()).toBe(7);\n    expect(exported() + new Local().n).toBe(10);\n  });\n});\nexport {\n  Local,\n  exported,\n  local,\n  plain as replain\n};\n//# debugId=fa2b002c-c5f2-54da-92a1-f0e8dad7d47e\n//# sourceMappingURL=spec-lib-forms.js.map\n',
  map: {
    version: 3,
    sources: ['forms.spec.ts', 'def.ts', 'forms.ts'],
    sourcesContent: [
      "import { describe, expect, it } from 'vitest';\nimport main from './def';\nimport { Box, gen, later, plain, settle, viaInner } from './forms';\n\nexport { plain as replain } from './forms';\n\nexport class Local {\n  n = 1;\n}\n\nexport const exported = () => 9;\n\nexport async function local(n: number) {\n  return n + 1;\n}\n\nconst once = ((r: number) => () => r + 1)(1);\nconst twice = (function (r: number) {\n  return () => r * 2;\n})(2);\nconst named = ((r: number) => r + 3)(plain());\n\ndescribe('forms', () => {\n  it('settles', async () => {\n    expect(await settle(2)).toBe(2);\n  });\n  it('loads', async () => {\n    expect(await new Box().load()).toBe(1);\n    expect(await later()).toBe(2);\n    expect(await viaInner()).toBe(4);\n    expect(await main()).toBe(5);\n  });\n  it('yields', async () => {\n    const got: number[] = [];\n    for await (const v of gen()) got.push(v);\n    expect(got).toEqual([1]);\n  });\n  it('calls at once', async () => {\n    expect(once()).toBe(2);\n    expect(twice()).toBe(4);\n    expect(named).toBe(6);\n    expect(await local(1)).toBe(2);\n    expect(await (async () => 7)()).toBe(7);\n    expect(exported() + new Local().n).toBe(10);\n  });\n});\n",
      'export default async function main() {\n  return 5;\n}\n',
      'export async function settle(rounds = 4) {\n  for (let i = 0; i < rounds; i++) await Promise.resolve();\n  return rounds;\n}\n\nexport class Box {\n  async load() {\n    return 1;\n  }\n}\n\nexport const later = async () => 2;\n\nexport async function* gen() {\n  yield 1;\n}\n\nexport function plain() {\n  return 3;\n}\n\nasync function inner() {\n  return 4;\n}\n\nexport const viaInner = () => inner();\n',
    ],
    mappings:
      ';;;AAAA,SAAS,UAAU,QAAQ,UAAU;;;ACArC,eAAO,OAA8B;AACnC,SAAO;AACT;;;ACFA,eAAsB,OAAO,SAAS,GAAG;AACvC,WAAS,IAAI,GAAG,IAAI,QAAQ,IAAK,OAAM,QAAQ,QAAQ;AACvD,SAAO;AACT;AAEO,IAAM,MAAN,MAAU;AAAA,EACf,MAAM,OAAO;AACX,WAAO;AAAA,EACT;AACF;AAEO,IAAM,QAAQ,YAAY;AAEjC,gBAAuB,MAAM;AAC3B,QAAM;AACR;AAEO,SAAS,QAAQ;AACtB,SAAO;AACT;AAEA,eAAe,QAAQ;AACrB,SAAO;AACT;AAEO,IAAM,WAAW,MAAM,MAAM;;;AFnB7B,IAAM,QAAN,MAAY;AAAA,EACjB,IAAI;AACN;AAEO,IAAM,WAAW,MAAM;AAE9B,eAAsB,MAAM,GAAW;AACrC,SAAO,IAAI;AACb;AAEA,IAAM,OAAQ,kBAAC,MAAc,MAAM,IAAI,GAAG,CAAC;AAC3C,IAAM,QAAS,0BAAU,GAAW;AAClC,SAAO,MAAM,IAAI;AACnB,GAAG,CAAC;AACJ,IAAM,SAAS,CAAC,MAAc,IAAI,GAAG,MAAM,CAAC;AAE5C,SAAS,SAAS,MAAM;AACtB,KAAG,WAAW,YAAY;AACxB,WAAO,MAAM,OAAO,CAAC,CAAC,EAAE,KAAK,CAAC;AAAA,EAChC,CAAC;AACD,KAAG,SAAS,YAAY;AACtB,WAAO,MAAM,IAAI,IAAI,EAAE,KAAK,CAAC,EAAE,KAAK,CAAC;AACrC,WAAO,MAAM,MAAM,CAAC,EAAE,KAAK,CAAC;AAC5B,WAAO,MAAM,SAAS,CAAC,EAAE,KAAK,CAAC;AAC/B,WAAO,MAAM,KAAK,CAAC,EAAE,KAAK,CAAC;AAAA,EAC7B,CAAC;AACD,KAAG,UAAU,YAAY;AACvB,UAAM,MAAgB,CAAC;AACvB,qBAAiB,KAAK,IAAI,EAAG,KAAI,KAAK,CAAC;AACvC,WAAO,GAAG,EAAE,QAAQ,CAAC,CAAC,CAAC;AAAA,EACzB,CAAC;AACD,KAAG,iBAAiB,YAAY;AAC9B,WAAO,KAAK,CAAC,EAAE,KAAK,CAAC;AACrB,WAAO,MAAM,CAAC,EAAE,KAAK,CAAC;AACtB,WAAO,KAAK,EAAE,KAAK,CAAC;AACpB,WAAO,MAAM,MAAM,CAAC,CAAC,EAAE,KAAK,CAAC;AAC7B,WAAO,OAAO,YAAY,GAAG,CAAC,EAAE,KAAK,CAAC;AACtC,WAAO,SAAS,IAAI,IAAI,MAAM,EAAE,CAAC,EAAE,KAAK,EAAE;AAAA,EAC5C,CAAC;AACH,CAAC;',
    names: [],
  },
};

// Built by `@nx/angular:unit-test` (splitting on, isolatedModules on: esbuild lowers the TypeScript) in a scratch copy, as the builder handed it to the transform.
const WRAPPED = {
  id: 'packages/p/src/forms.spec.ts',
  code: 'import "./chunk-CGZBV6BD.js";\n\n// packages/p/src/enum-exported.ts\nvar Color = /* @__PURE__ */ ((Color2) => {\n  Color2[Color2["Red"] = 0] = "Red";\n  Color2[Color2["Green"] = 1] = "Green";\n  return Color2;\n})(Color || {});\n\n// packages/p/src/enum-local.ts\nvar Dir = /* @__PURE__ */ ((Dir2) => {\n  Dir2[Dir2["Up"] = 0] = "Up";\n  Dir2[Dir2["Down"] = 1] = "Down";\n  return Dir2;\n})(Dir || {});\nfunction down() {\n  return Dir[1 /* Down */];\n}\n\n// packages/p/src/const-enum.ts\nvar twice = (k) => k * 2;\n\n// packages/p/src/string-enum.ts\nvar S = /* @__PURE__ */ ((S2) => {\n  S2["A"] = "a";\n  S2["B"] = "b";\n  return S2;\n})(S || {});\n\n// packages/p/src/computed-enum.ts\nvar C = ((C2) => {\n  C2[C2["A"] = "xy".length] = "A";\n  C2[C2["B"] = C2.A * 2] = "B";\n  return C2;\n})(C || {});\n\n// packages/p/src/merged-enum.ts\nvar M = /* @__PURE__ */ ((M2) => {\n  M2[M2["A"] = 1] = "A";\n  return M2;\n})(M || {});\nvar M = /* @__PURE__ */ ((M2) => {\n  M2[M2["B"] = 2] = "B";\n  return M2;\n})(M || {});\n\n// packages/p/src/enum-in-namespace.ts\nvar N1;\n((N12) => {\n  let E;\n  ((E2) => {\n    E2[E2["X"] = 3] = "X";\n  })(E = N12.E || (N12.E = {}));\n})(N1 || (N1 = {}));\n\n// packages/p/src/namespace-exported.ts\nvar N2;\n((N22) => {\n  N22.k = 2;\n  function f() {\n    return N22.k;\n  }\n  N22.f = f;\n})(N2 || (N2 = {}));\n\n// packages/p/src/namespace-dotted.ts\nvar A;\n((A2) => {\n  let B;\n  ((B2) => {\n    B2.v = 5;\n  })(B = A2.B || (A2.B = {}));\n})(A || (A = {}));\n\n// packages/p/src/namespace-nested.ts\nvar O;\n((O2) => {\n  let I;\n  ((I2) => {\n    I2.w = 6;\n  })(I = O2.I || (O2.I = {}));\n})(O || (O = {}));\n\n// packages/p/src/namespace-class.ts\nvar Q = class _Q {\n  static make() {\n    return new _Q();\n  }\n};\n((Q2) => {\n  Q2.tag = "q";\n})(Q || (Q = {}));\n\n// packages/p/src/namespace-function.ts\nfunction g() {\n  return 1;\n}\n((g2) => {\n  g2.extra = 2;\n})(g || (g = {}));\n\n// packages/p/src/namespace-functions.ts\nvar H;\n((H2) => {\n  function a() {\n    return 1;\n  }\n  H2.a = a;\n  H2.b = () => 2;\n  function c() {\n    return 3;\n  }\n  H2.d = c();\n})(H || (H = {}));\n\n// packages/p/src/namespace-local.ts\nvar L;\n((L2) => {\n  L2.q = 1;\n})(L || (L = {}));\nvar lq = () => L.q;\n\n// packages/p/src/forms.spec.ts\nit("enum-exported", () => {\n  expect(Color[0 /* Red */]).toBe("Red");\n});\nit("enum-local", () => {\n  expect(down()).toBe("Down");\n});\nit("const-enum", () => {\n  expect(twice(2 /* B */)).toBe(4);\n});\nit("string-enum", () => {\n  expect(Object.values(S)).toEqual(["a", "b"]);\n});\nit("computed-enum", () => {\n  expect(C.B + C[2].length).toBe(5);\n});\nit("merged-enum", () => {\n  expect(M[M.A] + M[2 /* B */]).toBe("AB");\n});\nit("enum-in-namespace", () => {\n  expect(N1.E[N1.E.X]).toBe("X");\n});\nit("namespace-exported", () => {\n  expect(N2.f()).toBe(2);\n});\nit("namespace-dotted", () => {\n  expect(A.B.v).toBe(5);\n});\nit("namespace-nested", () => {\n  expect(O.I.w).toBe(6);\n});\nit("namespace-class", () => {\n  expect(Q.tag + (Q.make() instanceof Q)).toBe("qtrue");\n});\nit("namespace-function", () => {\n  expect(g() + g.extra).toBe(3);\n});\nit("namespace-functions", () => {\n  expect(H.a() + H.b() + H.d).toBe(6);\n});\nit("namespace-local", () => {\n  expect(lq()).toBe(1);\n});\n//# debugId=d9396645-dc03-5ff5-8832-2a2a3d844a91\n//# sourceMappingURL=spec-forms.js.map\n',
  map: {
    version: 3,
    sources: [
      'enum-exported.ts',
      'enum-local.ts',
      'const-enum.ts',
      'string-enum.ts',
      'computed-enum.ts',
      'merged-enum.ts',
      'enum-in-namespace.ts',
      'namespace-exported.ts',
      'namespace-dotted.ts',
      'namespace-nested.ts',
      'namespace-class.ts',
      'namespace-function.ts',
      'namespace-functions.ts',
      'namespace-local.ts',
      'forms.spec.ts',
    ],
    sourcesContent: [
      'export enum Color {\n  Red,\n  Green,\n}\n',
      'enum Dir {\n  Up,\n  Down,\n}\nexport function down() {\n  return Dir[Dir.Down];\n}\n',
      'export const enum K {\n  A = 1,\n  B = 2,\n}\nexport const twice = (k: K) => k * 2;\n',
      "export enum S {\n  A = 'a',\n  B = 'b',\n}\n",
      "export enum C {\n  A = 'xy'.length,\n  B = A * 2,\n}\n",
      'export enum M {\n  A = 1,\n}\nexport enum M {\n  B = 2,\n}\n',
      'export namespace N1 {\n  export enum E {\n    X = 3,\n  }\n}\n',
      'export namespace N2 {\n  export const k = 2;\n  export function f() {\n    return k;\n  }\n}\n',
      'export namespace A.B {\n  export const v = 5;\n}\n',
      'export namespace O {\n  export namespace I {\n    export const w = 6;\n  }\n}\n',
      "export class Q {\n  static make() {\n    return new Q();\n  }\n}\nexport namespace Q {\n  export const tag = 'q';\n}\n",
      'export function g() {\n  return 1;\n}\nexport namespace g {\n  export const extra = 2;\n}\n',
      'export namespace H {\n  export function a() {\n    return 1;\n  }\n  export const b = () => 2;\n  function c() {\n    return 3;\n  }\n  export const d = c();\n}\n',
      'namespace L {\n  export const q = 1;\n}\nexport const lq = () => L.q;\n',
      "import { Color } from './enum-exported';\nimport { down } from './enum-local';\nimport { K, twice } from './const-enum';\nimport { S } from './string-enum';\nimport { C } from './computed-enum';\nimport { M } from './merged-enum';\nimport { N1 } from './enum-in-namespace';\nimport { N2 } from './namespace-exported';\nimport { A } from './namespace-dotted';\nimport { O } from './namespace-nested';\nimport { Q } from './namespace-class';\nimport { g } from './namespace-function';\nimport { H } from './namespace-functions';\nimport { lq } from './namespace-local';\nit('enum-exported', () => {\n  expect(Color[Color.Red]).toBe('Red');\n});\nit('enum-local', () => {\n  expect(down()).toBe('Down');\n});\nit('const-enum', () => {\n  expect(twice(K.B)).toBe(4);\n});\nit('string-enum', () => {\n  expect(Object.values(S)).toEqual(['a', 'b']);\n});\nit('computed-enum', () => {\n  expect(C.B + C[2]!.length).toBe(5);\n});\nit('merged-enum', () => {\n  expect(M[M.A]! + M[M.B]!).toBe('AB');\n});\nit('enum-in-namespace', () => {\n  expect(N1.E[N1.E.X]).toBe('X');\n});\nit('namespace-exported', () => {\n  expect(N2.f()).toBe(2);\n});\nit('namespace-dotted', () => {\n  expect(A.B.v).toBe(5);\n});\nit('namespace-nested', () => {\n  expect(O.I.w).toBe(6);\n});\nit('namespace-class', () => {\n  expect(Q.tag + (Q.make() instanceof Q)).toBe('qtrue');\n});\nit('namespace-function', () => {\n  expect(g() + g.extra).toBe(3);\n});\nit('namespace-functions', () => {\n  expect(H.a() + H.b() + H.d).toBe(6);\n});\nit('namespace-local', () => {\n  expect(lq()).toBe(1);\n});\n",
    ],
    mappings:
      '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',
    names: [
      'Color',
      'Dir',
      'S',
      'C',
      'M',
      'N1',
      'E',
      'N2',
      'A',
      'B',
      'O',
      'I',
      'Q',
      'g',
      'H',
      'L',
    ],
  },
};

// Built by `@nx/angular:unit-test` (splitting on, isolatedModules off: TypeScript lowers it, then esbuild bundles) in a scratch copy, as the builder handed it to the transform.
const WRAPPED_TS = {
  id: 'packages/p/src/forms.spec.ts',
  code: 'import "./chunk-CGZBV6BD.js";\n\n// packages/p/src/enum-exported.ts\nvar Color;\n(function(Color2) {\n  Color2[Color2["Red"] = 0] = "Red";\n  Color2[Color2["Green"] = 1] = "Green";\n})(Color || (Color = {}));\n\n// packages/p/src/enum-local.ts\nvar Dir;\n(function(Dir2) {\n  Dir2[Dir2["Up"] = 0] = "Up";\n  Dir2[Dir2["Down"] = 1] = "Down";\n})(Dir || (Dir = {}));\nfunction down() {\n  return Dir[Dir.Down];\n}\n\n// packages/p/src/const-enum.ts\nvar twice = (k) => k * 2;\n\n// packages/p/src/string-enum.ts\nvar S;\n(function(S2) {\n  S2["A"] = "a";\n  S2["B"] = "b";\n})(S || (S = {}));\n\n// packages/p/src/computed-enum.ts\nvar C;\n(function(C2) {\n  C2[C2["A"] = "xy".length] = "A";\n  C2[C2["B"] = C2.A * 2] = "B";\n})(C || (C = {}));\n\n// packages/p/src/merged-enum.ts\nvar M;\n(function(M2) {\n  M2[M2["A"] = 1] = "A";\n})(M || (M = {}));\n(function(M2) {\n  M2[M2["B"] = 2] = "B";\n})(M || (M = {}));\n\n// packages/p/src/enum-in-namespace.ts\nvar N1;\n(function(N12) {\n  let E;\n  (function(E2) {\n    E2[E2["X"] = 3] = "X";\n  })(E = N12.E || (N12.E = {}));\n})(N1 || (N1 = {}));\n\n// packages/p/src/namespace-exported.ts\nvar N2;\n(function(N22) {\n  N22.k = 2;\n  function f() {\n    return N22.k;\n  }\n  N22.f = f;\n})(N2 || (N2 = {}));\n\n// packages/p/src/namespace-dotted.ts\nvar A;\n(function(A2) {\n  var B;\n  (function(B2) {\n    B2.v = 5;\n  })(B = A2.B || (A2.B = {}));\n})(A || (A = {}));\n\n// packages/p/src/namespace-nested.ts\nvar O;\n(function(O2) {\n  let I;\n  (function(I2) {\n    I2.w = 6;\n  })(I = O2.I || (O2.I = {}));\n})(O || (O = {}));\n\n// packages/p/src/namespace-class.ts\nvar Q = class _Q {\n  static make() {\n    return new _Q();\n  }\n};\n(function(Q2) {\n  Q2.tag = "q";\n})(Q || (Q = {}));\n\n// packages/p/src/namespace-function.ts\nfunction g() {\n  return 1;\n}\n(function(g2) {\n  g2.extra = 2;\n})(g || (g = {}));\n\n// packages/p/src/namespace-functions.ts\nvar H;\n(function(H2) {\n  function a() {\n    return 1;\n  }\n  H2.a = a;\n  H2.b = () => 2;\n  function c() {\n    return 3;\n  }\n  H2.d = c();\n})(H || (H = {}));\n\n// packages/p/src/namespace-local.ts\nvar L;\n(function(L2) {\n  L2.q = 1;\n})(L || (L = {}));\nvar lq = () => L.q;\n\n// packages/p/src/forms.spec.ts\nit("enum-exported", () => {\n  expect(Color[Color.Red]).toBe("Red");\n});\nit("enum-local", () => {\n  expect(down()).toBe("Down");\n});\nit("const-enum", () => {\n  expect(twice(\n    2\n    /* K.B */\n  )).toBe(4);\n});\nit("string-enum", () => {\n  expect(Object.values(S)).toEqual(["a", "b"]);\n});\nit("computed-enum", () => {\n  expect(C.B + C[2].length).toBe(5);\n});\nit("merged-enum", () => {\n  expect(M[M.A] + M[M.B]).toBe("AB");\n});\nit("enum-in-namespace", () => {\n  expect(N1.E[N1.E.X]).toBe("X");\n});\nit("namespace-exported", () => {\n  expect(N2.f()).toBe(2);\n});\nit("namespace-dotted", () => {\n  expect(A.B.v).toBe(5);\n});\nit("namespace-nested", () => {\n  expect(O.I.w).toBe(6);\n});\nit("namespace-class", () => {\n  expect(Q.tag + (Q.make() instanceof Q)).toBe("qtrue");\n});\nit("namespace-function", () => {\n  expect(g() + g.extra).toBe(3);\n});\nit("namespace-functions", () => {\n  expect(H.a() + H.b() + H.d).toBe(6);\n});\nit("namespace-local", () => {\n  expect(lq()).toBe(1);\n});\n//# debugId=e155644b-7f83-5e96-9afb-14e12ce2323a\n//# sourceMappingURL=spec-forms.js.map\n',
  map: {
    version: 3,
    sources: [
      'enum-exported.ts',
      'enum-local.ts',
      'const-enum.ts',
      'string-enum.ts',
      'computed-enum.ts',
      'merged-enum.ts',
      'enum-in-namespace.ts',
      'namespace-exported.ts',
      'namespace-dotted.ts',
      'namespace-nested.ts',
      'namespace-class.ts',
      'namespace-function.ts',
      'namespace-functions.ts',
      'namespace-local.ts',
      'forms.spec.ts',
    ],
    sourcesContent: [
      'export enum Color {\n  Red,\n  Green,\n}\n',
      'enum Dir {\n  Up,\n  Down,\n}\nexport function down() {\n  return Dir[Dir.Down];\n}\n',
      'export const enum K {\n  A = 1,\n  B = 2,\n}\nexport const twice = (k: K) => k * 2;\n',
      "export enum S {\n  A = 'a',\n  B = 'b',\n}\n",
      "export enum C {\n  A = 'xy'.length,\n  B = A * 2,\n}\n",
      'export enum M {\n  A = 1,\n}\nexport enum M {\n  B = 2,\n}\n',
      'export namespace N1 {\n  export enum E {\n    X = 3,\n  }\n}\n',
      'export namespace N2 {\n  export const k = 2;\n  export function f() {\n    return k;\n  }\n}\n',
      'export namespace A.B {\n  export const v = 5;\n}\n',
      'export namespace O {\n  export namespace I {\n    export const w = 6;\n  }\n}\n',
      "export class Q {\n  static make() {\n    return new Q();\n  }\n}\nexport namespace Q {\n  export const tag = 'q';\n}\n",
      'export function g() {\n  return 1;\n}\nexport namespace g {\n  export const extra = 2;\n}\n',
      'export namespace H {\n  export function a() {\n    return 1;\n  }\n  export const b = () => 2;\n  function c() {\n    return 3;\n  }\n  export const d = c();\n}\n',
      'namespace L {\n  export const q = 1;\n}\nexport const lq = () => L.q;\n',
      "import { Color } from './enum-exported';\nimport { down } from './enum-local';\nimport { K, twice } from './const-enum';\nimport { S } from './string-enum';\nimport { C } from './computed-enum';\nimport { M } from './merged-enum';\nimport { N1 } from './enum-in-namespace';\nimport { N2 } from './namespace-exported';\nimport { A } from './namespace-dotted';\nimport { O } from './namespace-nested';\nimport { Q } from './namespace-class';\nimport { g } from './namespace-function';\nimport { H } from './namespace-functions';\nimport { lq } from './namespace-local';\nit('enum-exported', () => {\n  expect(Color[Color.Red]).toBe('Red');\n});\nit('enum-local', () => {\n  expect(down()).toBe('Down');\n});\nit('const-enum', () => {\n  expect(twice(K.B)).toBe(4);\n});\nit('string-enum', () => {\n  expect(Object.values(S)).toEqual(['a', 'b']);\n});\nit('computed-enum', () => {\n  expect(C.B + C[2]!.length).toBe(5);\n});\nit('merged-enum', () => {\n  expect(M[M.A]! + M[M.B]!).toBe('AB');\n});\nit('enum-in-namespace', () => {\n  expect(N1.E[N1.E.X]).toBe('X');\n});\nit('namespace-exported', () => {\n  expect(N2.f()).toBe(2);\n});\nit('namespace-dotted', () => {\n  expect(A.B.v).toBe(5);\n});\nit('namespace-nested', () => {\n  expect(O.I.w).toBe(6);\n});\nit('namespace-class', () => {\n  expect(Q.tag + (Q.make() instanceof Q)).toBe('qtrue');\n});\nit('namespace-function', () => {\n  expect(g() + g.extra).toBe(3);\n});\nit('namespace-functions', () => {\n  expect(H.a() + H.b() + H.d).toBe(6);\n});\nit('namespace-local', () => {\n  expect(lq()).toBe(1);\n});\n",
    ],
    mappings:
      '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',
    names: [
      'Color',
      'Dir',
      'S',
      'C',
      'M',
      'N1',
      'E',
      'N2',
      'A',
      'B',
      'O',
      'I',
      'Q',
      'g',
      'H',
      'L',
    ],
  },
};

describe('marked outputs kept in the store', () => {
  let root: string;
  let n = 0;
  const STORE_MODULE = fileURLToPath(
    new URL('../../../alibi/src/lib/store.ts', import.meta.url),
  );

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'alibi-kept-store-'));
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function keptOf(id: string, imports: string[] = [], tag = 'x'): KeptBuilt {
    return {
      key: `key ${tag}`,
      code: `code ${tag}`,
      map: { version: 3, sources: [id], mappings: 'AAAA', names: [], tag },
      lost: [],
      unmarked: [],
      asked: [[`fn\0${id}:0`, 'true']],
      imports,
    };
  }

  it('a kept output of built code reads back as written, its map byte for byte; it is kept by entry id and project; clear removes it', () => {
    const s = new Store(join(root, `s${n++}`), 'p');
    const kept = keptIn(s.addon('angular'));
    const k = keptOf('/w/a.spec.ts');
    expect(kept.transformed('/w/a.spec.ts')).toBeUndefined();
    kept.writeTransformed('/w/a.spec.ts', k);
    const got = kept.transformed('/w/a.spec.ts');
    expect(got).toEqual(k);
    expect(JSON.stringify(got?.map)).toBe(JSON.stringify(k.map));
    expect(kept.transformed('/w/b.spec.ts')).toBeUndefined();
    expect(
      keptIn(new Store(s.dir, 'q').addon('angular')).transformed(
        '/w/a.spec.ts',
      ),
    ).toBeUndefined();
    kept.writeTransformed('/w/a.spec.ts', keptOf('/w/a.spec.ts', [], 'y'));
    expect(kept.transformed('/w/a.spec.ts')?.code).toBe('code y');
    expect(
      readdirSync(join(s.dir, 'addons'), { recursive: true }).filter((f) =>
        String(f).endsWith('.json'),
      ),
    ).toHaveLength(1);
    s.clear();
    expect(readdirSync(s.dir)).toEqual([]);
    expect(kept.transformed('/w/a.spec.ts')).toBeUndefined();
  });

  it('the first write of a store prunes kept outputs: of an entry whose file is gone, of a chunk no kept file entry imports, and what does not read', () => {
    const dir = join(root, `s${n++}`);
    const files = join(root, `files${n++}`);
    mkdirSync(files);
    const spec = join(files, 'a.spec.ts');
    const other = join(files, 'b.spec.ts');
    writeFileSync(spec, '');
    writeFileSync(other, '');
    const chunk = (c: string) => join(files, `chunk-${c}.js`);
    const first = keptIn(new Store(dir, 'p').addon('angular'));
    first.writeTransformed(spec, keptOf(spec, [chunk('1')]));
    first.writeTransformed(other, keptOf(other, [chunk('2')]));
    first.writeTransformed(chunk('1'), keptOf(chunk('1'), [chunk('3')]));
    first.writeTransformed(chunk('2'), keptOf(chunk('2')));
    first.writeTransformed(chunk('3'), keptOf(chunk('3')));
    first.writeTransformed(chunk('4'), keptOf(chunk('4')));
    const folder = dirname(keptPath(dir, 'p', spec));
    writeFileSync(join(folder, 'broken.json'), '{');
    writeFileSync(join(folder, 'next.json.tmp-1-abc'), '{');
    const ids = [spec, other, ...['1', '2', '3', '4'].map(chunk)];
    expect(ids.map((id) => first.transformed(id) !== undefined)).toEqual(
      ids.map(() => true),
    );
    rmSync(other);
    const second = keptIn(new Store(dir, 'p').addon('angular'));
    second.writeTransformed(chunk('5'), keptOf(chunk('5')));
    expect(
      [...ids, chunk('5')].map((id) => second.transformed(id) !== undefined),
    ).toEqual([true, false, true, false, true, false, true]);
    expect(readdirSync(folder).sort()).toEqual(
      [
        ...[spec, chunk('1'), chunk('3'), chunk('5')].map((id) =>
          basename(keptPath(dir, 'p', id)),
        ),
        'next.json.tmp-1-abc',
      ].sort(),
    );
    second.writeTransformed(chunk('6'), keptOf(chunk('6')));
    expect(second.transformed(chunk('5'))).toBeDefined();
  });

  it('a kept output written into the addon folder leaves the handover and the note of the step there', () => {
    const s = new Store(join(root, `s${n++}`), 'p');
    const folder = s.addon('angular');
    const h = {
      outside: 'o',
      parts: {},
      envFiles: [],
      env: { key: 'k', parts: [] },
      inside: {},
      pre: {},
      triggers: [],
      settings: {},
    };
    folder.write(HANDOVER('p'), JSON.stringify(h));
    folder.write(
      'note\np',
      JSON.stringify({ outside: 'o', names: [], environment: 'e' }),
    );
    const id = join(root, 'gone.spec.ts');
    const old = join(root, 'old.spec.ts');
    writeFileSync(old, '');
    const was = keptOf(old);
    folder.write(old, JSON.stringify({ ...was, map: JSON.stringify(was.map) }));
    const kept = keptIn(folder);
    kept.writeTransformed(id, keptOf(id));
    expect(folder.read(old)).toBeUndefined();
    expect(handover(folder, 'p')).toEqual(h);
    expect(noteOf(folder, 'p')).toEqual({
      outside: 'o',
      names: [],
      environment: 'e',
    });
    expect(kept.transformed(id)).toEqual(keptOf(id));
  });

  /** Runs a node script under a time limit; resolves with its exit code. */
  function node(
    script: string,
    args: string[],
    ms: number,
  ): Promise<number | null> {
    return new Promise((done, fail) => {
      const child = spawn(process.execPath, [script, ...args], {
        stdio: ['ignore', 'ignore', 'inherit'],
        timeout: ms,
      });
      child.on('error', fail);
      child.on('exit', (code) => done(code));
    });
  }

  // The text the keeper writes for one kept output, written through the store alone: node loads no module that imports without an extension.
  const WRITER = `
const [, , module, dir, prefix, count] = process.argv;
const { Store } = await import(module);
const folder = new Store(dir).addon('angular');
for (let i = 0; i < Number(count); i++) {
  const tag = i % 2 === 0 ? prefix : prefix.toUpperCase();
  folder.write(${JSON.stringify(KEPT_ID('/w/same.spec.ts'))}, JSON.stringify({ key: tag, code: tag.repeat(200000), map: JSON.stringify({ tag }), lost: [], unmarked: [], asked: [], imports: [] }));
}
`;

  it('two processes writing one kept output at once: a reader never sees half of one, and it ends as one of them', async () => {
    const s = new Store(join(root, `s${n++}`));
    const path = join(root, 'writer.mjs');
    writeFileSync(path, WRITER);
    const writers = Promise.all([
      node(path, [STORE_MODULE, s.dir, 'x', '300'], 60_000),
      node(path, [STORE_MODULE, s.dir, 'y', '300'], 60_000),
    ]);
    let done = false;
    void writers.then(() => (done = true));
    const seen = new Set<string>();
    while (!done) {
      for (let k = 0; k < 20; k++) {
        const got = keptIn(new Store(s.dir).addon('angular')).transformed(
          '/w/same.spec.ts',
        );
        if (got === undefined) continue;
        expect(got.code).toBe(got.key.repeat(200000));
        expect(got.map).toEqual({ tag: got.key });
        seen.add(got.key);
      }
      await new Promise((r) => setImmediate(r));
    }
    expect(await writers).toEqual([0, 0]);
    expect(seen.size).toBeGreaterThan(1);
    const last = keptIn(s.addon('angular')).transformed('/w/same.spec.ts');
    expect(['X', 'Y']).toContain(last?.key);
    expect(
      readdirSync(dirname(keptPath(s.dir, undefined, '/w/same.spec.ts'))),
    ).toHaveLength(1);
  }, 70_000);
});

const MODULES = resolve(import.meta.dirname, '../../../../node_modules');

/** The stamp the core hands the marks of one run, with `tool` as the answering addon's own files. */
async function stampOf(tool: string): Promise<string> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-stamp-')));
  mkdirSync(join(dir, 'node_modules'));
  for (const name of readdirSync(MODULES))
    if (!name.startsWith('.') || name === '.bin' || name === '.pnpm')
      symlinkSync(join(MODULES, name), join(dir, 'node_modules', name));
  writeFileSync(join(dir, 'package.json'), '{ "type": "module" }\n');
  writeFileSync(
    join(dir, 'a.spec.ts'),
    "import { expect, it } from 'vitest';\nit('one', () => expect(1).toBe(1));\n",
  );
  const stamps = new Set<string>();
  const exitCode = process.exitCode;
  const v = await createVitest(
    'test',
    { root: dir, config: false, reporters: [], watch: false },
    {
      plugins: [
        alibi({ internalRecordOnly: true, addons: [] }),
        {
          name: 'register',
          configureVitest({ project: p, vitest: w }) {
            const state = Session.existing(w)?.states.get(p.name);
            if (state === undefined) throw new Error('no state');
            (state as { addon?: Addon }).addon = {
              name: 'angular',
              tool: { dir: tool, entries: ['entry'] },
            };
            state.platform = {
              ...state.platform,
              marks: (_code, _id, i) => {
                stamps.add(i.stamp());
                return null;
              },
            };
          },
        },
      ],
      cacheDir: join(dir, '.vite'),
      logLevel: 'silent',
      test: { include: ['**/*.spec.ts'], fsModuleCache: false, maxWorkers: 1 },
    },
  );
  try {
    const result = await v.runTestSpecifications(
      await v.globTestSpecifications(),
      true,
    );
    expect(
      result.testModules.flatMap((m) =>
        [...m.children.allTests()].map((t: TestCase) => t.result().state),
      ),
    ).toEqual(['passed']);
  } finally {
    await v.close();
    process.exitCode = exitCode;
  }
  expect(stamps.size).toBe(1);
  return [...stamps][0]!;
}

describe('the stamp of kept marked output', { timeout: 60_000 }, () => {
  it('moves when a file of the addon’s folder changes and the core’s do not', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-stamp-tool-')));
    const folder = (name: string, text: string) => {
      mkdirSync(join(root, name));
      writeFileSync(join(root, name, 'entry.ts'), text);
      return join(root, name);
    };
    const one = await stampOf(folder('one', 'export const v = 1;\n'));
    const same = await stampOf(folder('same', 'export const v = 1;\n'));
    const changed = await stampOf(folder('changed', 'export const v = 2;\n'));
    expect(same).toBe(one);
    expect(changed).not.toBe(one);
    expect(changed.split('\n').slice(0, -1)).toEqual(
      one.split('\n').slice(0, -1),
    );
  });
});
