import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { transformWithOxc, type Plugin } from 'vite';
import { createVitest, type JsonTestResults } from 'vitest/node';
import { instrument } from './instrument';
import { parse } from './parse';
import { alibi } from './plugin';

/**
 * The differences test262, node's own tests and vitest's own tests found in the
 * tool's marks, each as the suites reduced it. A program runs in node as it is,
 * and as the tool marks it with the recorder installed as a worker installs it;
 * a project runs under vitest without the plugin and with it.
 */
let dir = '';

beforeAll(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-pins-')));
  mkdirSync(join(dir, 'marked'));
  const source = readFileSync(join(import.meta.dirname, 'recorder.ts'), 'utf8');
  const { code } = await transformWithOxc(source, 'recorder.ts');
  writeFileSync(join(dir, 'recorder.mjs'), code);
  writeFileSync(
    join(dir, 'preload.mjs'),
    "import { Recorder } from './recorder.mjs';\nRecorder.install(globalThis).startFile();\n",
  );
});

type Outcome = { status: number | null; out: string; error: string };

function node(file: string, recorder: boolean): Outcome {
  const preload = pathToFileURL(join(dir, 'preload.mjs')).href;
  const r = spawnSync(
    process.execPath,
    [...(recorder ? ['--import', preload] : []), file],
    { cwd: dir, encoding: 'utf8', timeout: 60_000 },
  );
  const error = (
    stripVTControlCharacters(r.stderr ?? '')
      .split('\n')
      .find((l) => /^[A-Za-z]*(Error|Exception)\b|^Error \[/.test(l)) ?? ''
  )
    .replaceAll(`${dir}/marked/`, '<dir>/')
    .replaceAll(`${dir}/`, '<dir>/');
  // nx forces color on; the assertions read the text, as a plain run prints it
  return {
    status: r.status,
    out: stripVTControlCharacters(r.stdout ?? '').trim(),
    error,
  };
}

/** The program run plain, and marked as a source file with the recorder installed, under the same name one folder down. */
function pair(name: string, text: string, files: Record<string, string> = {}) {
  for (const [path, t] of Object.entries(files))
    writeFileSync(join(dir, path), t);
  const file = join(dir, name);
  writeFileSync(file, text);
  const parsed = parse(file, text);
  const out =
    parsed && instrument(parsed, name, () => undefined, { spec: false });
  if (out === undefined) throw new Error(`the tool marks nothing in ${name}`);
  const marked = join(dir, 'marked', name);
  writeFileSync(marked, out.code);
  return {
    plain: node(file, false),
    marked: node(marked, true),
    code: out.code,
  };
}

describe('an import() keeps its own function', () => {
  it('import(await x) in an async function and at the top of a module parses and loads', () => {
    const r = pair(
      'd1.mjs',
      'async function f() { return import(await "node:path"); }\nconst top = await import(await "node:path");\nf().then((m) => console.log(typeof m.join, typeof top.join));',
    );
    expect(r.plain).toEqual({ status: 0, out: 'function function', error: '' });
    expect(r.marked).toEqual(r.plain);
  });

  it('import(yield) in a sloppy generator takes the value next() hands in', () => {
    const r = pair(
      'd2.cjs',
      'function* g() { return import(yield); }\nconst it = g();\nit.next();\nit.next("node:path").value.then((m) => console.log(typeof m.join), (e) => console.log(e.name));',
    );
    expect(r.plain).toEqual({ status: 0, out: 'function', error: '' });
    expect(r.marked).toEqual(r.plain);
  });

  it('import(yield) and import(yield* …) in strict code parse', () => {
    const r = pair(
      'd2s.cjs',
      '"use strict";\nfunction* inner() { return yield 1; }\nfunction* g() { const a = import(yield); const b = import(yield* inner()); return [a, b]; }\nconst it = g();\nit.next();\nit.next("node:path");\nPromise.all(it.next("node:url").value).then((ms) => console.log(ms.map((m) => typeof m.default).join()));',
    );
    expect(r.plain).toEqual({ status: 0, out: 'object,object', error: '' });
    expect(r.marked).toEqual(r.plain);
  });

  it('evaluates the specifier and the options once each, in the order plain code does, with its own this, arguments, new.target and super', () => {
    const r = pair(
      'order.mjs',
      [
        'const log = [];',
        'const t = (s, v) => { log.push(s); return v; };',
        'const m = "node:path";',
        'const f = () => t("f", m);',
        'await import(f()).then(() => log.push("f done"));',
        'await import(t("a", m), t("b", undefined));',
        'await import(await t("aw", m));',
        'await import(`${t("tpl", "node")}:path`);',
        'function* g() { return import(yield t("y", 0)); }',
        'const it = g(); it.next(); await it.next(m).value; log.push("yield done");',
        'async function d(p = import(t("dflt", m))) { await p; log.push("dflt done"); }',
        'await d();',
        'class C { f = import(t("field", m)); }',
        'await new C().f; log.push("field done");',
        'class B { get spec() { log.push("super"); return m; } }',
        'class D extends B { load() { return import(super.spec); } }',
        'await new D().load();',
        'function th() { return import(this.s); }',
        'await th.call({ get s() { log.push("this"); return m; } });',
        'function ar() { return import(arguments[0]); }',
        'await ar(m); log.push("arguments done");',
        'function nt() { return import(new.target ? "nope" : m); }',
        'await nt(); log.push("new.target done");',
        'try { await import(t("throws", { toString() { throw new RangeError("x"); } })); } catch (e) { log.push(`caught ${e.name}`); }',
        'try { import(t("sync", m), (() => { throw new SyntaxError("y"); })()); } catch (e) { log.push(`thrown ${e.name}`); }',
        'console.log(JSON.stringify(log));',
      ].join('\n'),
    );
    expect(r.plain.status).toBe(0);
    expect(JSON.parse(r.plain.out)).toEqual([
      'f',
      'f done',
      'a',
      'b',
      'aw',
      'tpl',
      'y',
      'yield done',
      'dflt',
      'dflt done',
      'field',
      'field done',
      'super',
      'this',
      'arguments done',
      'new.target done',
      'throws',
      'caught RangeError',
      'sync',
      'thrown SyntaxError',
    ]);
    expect(r.marked).toEqual(r.plain);
    expect(r.code).not.toContain('=> import(');
  });
});

describe('the recorder passes an import rejection on as it is', () => {
  it('an import that rejects with nobody listening is an unhandled rejection, as plain', () => {
    const r = pair(
      'd3.mjs',
      'import("./missing.mjs");\nsetTimeout(() => console.log("end"), 50);',
    );
    expect(r.plain.status).toBe(1);
    expect(r.plain.error).toMatch(/ERR_MODULE_NOT_FOUND/);
    expect(r.marked).toEqual(r.plain);
  });

  it('a listener hears the same unhandled rejection once, and a handled one not at all', () => {
    const r = pair(
      'd3b.mjs',
      [
        'const heard = [];',
        'process.on("unhandledRejection", (e) => heard.push(e.code));',
        'process.on("rejectionHandled", () => heard.push("handled later"));',
        'import("./missing-a.mjs");',
        'import("./missing-b.mjs").catch((e) => heard.push(`caught ${e.code}`));',
        'const late = import("./missing-c.mjs");',
        'setTimeout(() => { late.catch(() => heard.push("caught late")); }, 20);',
        'setTimeout(() => console.log(JSON.stringify(heard)), 80);',
      ].join('\n'),
    );
    expect(r.plain.status).toBe(0);
    expect(JSON.parse(r.plain.out)).toEqual([
      'caught ERR_MODULE_NOT_FOUND',
      'ERR_MODULE_NOT_FOUND',
      'ERR_MODULE_NOT_FOUND',
      'caught late',
      'handled later',
    ]);
    expect(r.marked).toEqual(r.plain);
  });
});

describe('the recorder is invisible to a walk of the global object', () => {
  it("Object.keys, for … in, a spread and node's own leak check do not see it", () => {
    const r = pair(
      'd4.mjs',
      [
        'const keys = Object.keys(globalThis).filter((k) => k.startsWith("__alibi"));',
        'const walked = []; for (const k in globalThis) if (k.startsWith("__alibi")) walked.push(k);',
        'const spread = Object.keys({ ...globalThis }).filter((k) => k.startsWith("__alibi"));',
        'function f() { return 1; }',
        'console.log(JSON.stringify([keys, walked, spread, f()]));',
      ].join('\n'),
    );
    expect(r.plain).toEqual({ status: 0, out: '[[],[],[],1]', error: '' });
    expect(r.marked).toEqual(r.plain);
  });
});

describe('named differences the suites found, each shown', () => {
  it('a program that declares its own globalThis takes the mark', () => {
    const constant = pair(
      'd5d.mjs',
      'const globalThis = { name: "mine" };\nfunction f() { return 1; }\nconsole.log(f());',
    );
    expect(constant.plain).toEqual({ status: 0, out: '1', error: '' });
    expect(constant.marked.status).toBe(1);
    expect(constant.marked.error).toBe(
      'TypeError: globalThis.__alibi_h is not a function',
    );
    const parameter = pair(
      'd5c.mjs',
      'function f(globalThis) { return 1; }\nconsole.log(f(undefined));',
    );
    expect(parameter.plain).toEqual({ status: 0, out: '1', error: '' });
    expect(parameter.marked.error).toBe(
      "TypeError: Cannot read properties of undefined (reading '__alibi_h')",
    );
  });

  it("node's assert.ok quotes the marked source of its argument", () => {
    const r = pair(
      'd6.mjs',
      'import assert from "node:assert";\ntry { assert.ok((() => false)()); } catch (e) { console.log(JSON.stringify(e.message)); }',
    );
    expect(JSON.parse(r.plain.out)).toBe(
      'The expression evaluated to a falsy value:\n\n  assert.ok((() => false)())\n',
    );
    expect(JSON.parse(r.marked.out)).toBe(
      'The expression evaluated to a falsy value:\n\n  assert.ok((() => (globalThis.__alibi_h("d6.mjs:51"), (false)))())\n',
    );
  });
});

const MODULES = resolve(import.meta.dirname, '../../../../node_modules');

/** A project in a fresh folder with a real `node_modules` of links. */
function project(files: Record<string, string>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-pins-vt-')));
  mkdirSync(join(root, 'node_modules'));
  for (const name of readdirSync(MODULES))
    symlinkSync(join(MODULES, name), join(root, 'node_modules', name));
  const all = { 'package.json': '{ "type": "module" }\n', ...files };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

/** Each test's state and first message line, each file's; and which of the project's files vite transformed, marked or not. */
async function vitest(root: string, marked: boolean) {
  const seen: Record<string, boolean> = {};
  const probe: Plugin = {
    name: 'probe',
    enforce: 'post',
    transform(code, id) {
      if (id.startsWith(`${root}/`))
        seen[id.slice(root.length + 1)] = code.includes('__alibi_');
    },
  };
  const json = join(root, marked ? '.marked.json' : '.plain.json');
  const exitCode = process.exitCode;
  const v = await createVitest(
    {
      root,
      config: false,
      watch: false,
      reporters: ['json'],
      outputFile: { json },
    },
    {
      plugins: [...(marked ? [alibi()] : []), probe],
      cacheDir: join(root, marked ? '.vite-marked' : '.vite-plain'),
      logLevel: 'silent',
      test: { include: ['**/*.spec.ts'], fsModuleCache: false, maxWorkers: 2 },
    },
  );
  try {
    await v.start([]);
  } finally {
    await v.close();
    process.exitCode = exitCode;
  }
  const tests: Record<string, string> = {};
  const r = JSON.parse(readFileSync(json, 'utf8')) as JsonTestResults;
  for (const f of r.testResults) {
    const file = f.name.slice(root.length + 1);
    tests[file] = `${f.status} ${f.message.split('\n')[0]}`;
    for (const a of f.assertionResults)
      tests[`${file} > ${a.fullName}`] =
        `${a.status} ${(a.failureMessages ?? []).map((m) => m.split('\n')[0]).join(' | ')}`;
  }
  return { tests, seen };
}

const X = 'export const x = 1;\n';
const mocking = (call: string, check: string) =>
  `import { expect, it, vi, vitest } from 'vitest';\nimport { x } from './x';\n${call}\nit('t', async () => { void vitest; ${check} });\n`;
const GETTER =
  'var b = { x: 1 };\nObject.defineProperty(exports, "x", { enumerable: true, get: function () { return b.x; } });\nexports.y = 2;\n';
const named = (from: string) =>
  `import { expect, it } from 'vitest';\nimport { x, y } from '${from}';\nit('t', () => { expect([x, y]).toEqual([1, 2]); });\n`;

describe(
  'under vitest, with the plugin and without',
  { timeout: 240_000 },
  () => {
    let plain: Awaited<ReturnType<typeof vitest>>;
    let marked: Awaited<ReturnType<typeof vitest>>;

    beforeAll(async () => {
      const root = project({
        'x.ts': X,
        '__mocks__/x.ts': 'export const x = 3;\n',
        'mock.spec.ts': mocking(
          "vi.mock(import('./x'), () => ({ x: 2 }));",
          'expect(x).toBe(2);',
        ),
        'await.spec.ts': mocking(
          "vi.mock(await import('./x'), () => ({ x: 2 }));",
          'expect(x).toBe(2);',
        ),
        'typed.spec.ts': mocking(
          "vi.mock(import('./x') as any, async (load: any) => ({ ...(await load()), x: 2 }));",
          'expect(x).toBe(2);',
        ),
        'alias.spec.ts': mocking(
          "vitest.mock(import('./x'), () => ({ x: 2 }));",
          'expect(x).toBe(2);',
        ),
        'auto.spec.ts': mocking(
          "vi.mock(import('./x'));",
          'expect(x).toBe(3);',
        ),
        'unmock.spec.ts': mocking(
          "vi.mock('./x', () => ({ x: 2 }));\nvi.unmock(import('./x'));",
          'expect(x).toBe(1);',
        ),
        'domock.spec.ts': mocking(
          "vi.doMock(import('./x'), () => ({ x: 5 }));",
          "expect([x, (await import('./x')).x]).toEqual([1, 5]);",
        ),
        'dounmock.spec.ts': mocking(
          "vi.doMock('./x', () => ({ x: 5 }));\nvi.doUnmock(await import('./x'));",
          "expect((await import('./x')).x).toBe(1);",
        ),
        'inner.spec.ts': mocking(
          "it('inner', async () => { vi.doMock(import('./x'), () => ({ x: 7 })); expect((await import('./x')).x).toBe(7); });",
          'expect(x).toBe(1);',
        ),
        'a.cjs': GETTER,
        'cjs.spec.ts': named('./a.cjs'),
        'sub/package.json': '{ "type": "commonjs" }\n',
        'sub/a.js': GETTER,
        'js.spec.ts': named('./sub/a.js'),
      });
      plain = await vitest(root, false);
      marked = await vitest(root, true);
    });

    it('an import() vitest reads as the path of a mock is left as written: every file passes as it does plain', () => {
      const files = Object.keys(plain.tests).filter((k) => !k.includes(' > '));
      expect(files.length).toBe(11);
      for (const [key, state] of Object.entries(plain.tests))
        expect(state, key).toMatch(/^passed/);
      expect(marked.tests).toEqual(plain.tests);
      expect(marked.seen['mock.spec.ts']).toBe(true);
    });

    it('a CommonJS file vite transforms is marked, and its named exports are what they are plain', () => {
      expect(plain.seen).toMatchObject({ 'a.cjs': false, 'sub/a.js': false });
      expect(marked.seen).toMatchObject({ 'a.cjs': true, 'sub/a.js': true });
      expect(marked.tests['cjs.spec.ts > t']).toBe('passed ');
      expect(marked.tests['js.spec.ts > t']).toBe('passed ');
    });
  },
);
