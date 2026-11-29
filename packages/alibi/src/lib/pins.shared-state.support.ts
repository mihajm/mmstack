import {
  appendFileSync,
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
import { Writable } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import { expect } from 'vitest';
import { createVitest } from 'vitest/node';
import type { InlineConfig, JsonTestResults } from 'vitest/node';
import type * as Plugin from './plugin';

const MODULES = resolve(import.meta.dirname, '../../../../node_modules');
const ROOT = process.env['ALIBI_PINS_DIR'] ?? tmpdir();
const PLUGIN =
  process.env['ALIBI_PINS_PLUGIN'] ?? resolve(import.meta.dirname, 'plugin.ts');

const { alibi } = (await import(PLUGIN)) as typeof Plugin;

export type Files = Record<string, string>;

export type Edit = readonly [path: string, from: string, to: string];

export type Test = { status: string; messages: string[] };

export type View = {
  code: number | string | undefined;
  totals: Record<string, number | boolean>;
  tests: Record<string, Test>;
  errors: string[];
};

export type Run = View & { out: string };

function modules(dir: string) {
  mkdirSync(join(dir, 'node_modules'));
  for (const name of readdirSync(MODULES))
    if (!name.startsWith('.') || name === '.bin' || name === '.pnpm')
      symlinkSync(join(MODULES, name), join(dir, 'node_modules', name));
}

export function project(name: string, files: Files): string {
  mkdirSync(ROOT, { recursive: true });
  const dir = realpathSync(mkdtempSync(join(ROOT, `${name}-`)));
  modules(dir);
  for (const [path, text] of Object.entries({
    'package.json': '{ "type": "module" }\n',
    ...files,
  })) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

export function edit(dir: string, [path, from, to]: Edit) {
  const text = readFileSync(join(dir, path), 'utf8');
  if (!text.includes(from)) throw new Error(`${path} holds no ${from}`);
  writeFileSync(join(dir, path), text.replace(from, to));
}

function testsOf(dir: string, json: string) {
  const report = JSON.parse(readFileSync(json, 'utf8')) as JsonTestResults;
  const tests: Record<string, Test> = {};
  for (const f of report.testResults) {
    const file = f.name.slice(dir.length + 1);
    tests[`${file} (file)`] = {
      status: f.status,
      messages: f.message === '' ? [] : [f.message.split('\n')[0]!],
    };
    const seen: Record<string, number> = {};
    for (const a of f.assertionResults) {
      const n = (seen[a.fullName] = (seen[a.fullName] ?? 0) + 1);
      tests[`${file} > ${a.fullName}${n > 1 ? ` #${n}` : ''}`] = {
        status: a.status,
        messages: (a.failureMessages ?? []).map((m) => m.split('\n')[0]!),
      };
    }
  }
  const { numTotalTests, numPassedTests, numFailedTests } = report;
  const { numPendingTests, numTodoTests, success } = report;
  return {
    tests,
    totals: {
      numTotalTests,
      numPassedTests,
      numFailedTests,
      numPendingTests,
      numTodoTests,
      success,
    },
  };
}

const errorsOf = (out: string) =>
  out
    .split('\n')
    .map((l) => stripVTControlCharacters(l).trim())
    .filter((l) => /^(Errors\s|Error: |⎯+ Unhandled)/.test(l))
    .sort();

let runs = 0;

export async function go(
  dir: string,
  o: { plugin?: boolean; test?: InlineConfig } = {},
): Promise<Run> {
  const n = ++runs;
  let out = '';
  const sink = new Writable({
    write(chunk, _e, done) {
      out += String(chunk);
      done();
    },
  });
  const json = join(dir, `.r${n}.json`);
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
      plugins: o.plugin === false ? [] : [alibi()],
      cacheDir: join(dir, `.vite${n}`),
      logLevel: 'silent',
      test: {
        include: ['**/*.spec.ts'],
        fsModuleCache: false,
        maxWorkers: 2,
        ...o.test,
      },
    },
    { stdout: sink, stderr: sink },
  );
  let code: Run['code'];
  try {
    await v.start([]);
  } finally {
    await v.close();
    code = process.exitCode;
    process.exitCode = exitCode;
  }
  return { ...testsOf(dir, json), code, errors: errorsOf(out), out };
}

export const view = (r: Run): View => ({
  code: r.code,
  totals: r.totals,
  tests: r.tests,
  errors: r.errors,
});

const GUARD = /guard/i;

export type Seen = { step: string; tool: Run; plain: Run };

/** A tool run and a plain run of the same files: states, first message lines, totals, errors, exit code, and no word of a guard. */
export async function same(
  dir: string,
  step: string,
  test?: InlineConfig,
  compare = true,
): Promise<Seen> {
  const tool = await go(dir, { test });
  const plain = await go(dir, { plugin: false, test });
  record(dir, { step, tool: view(tool), plain: view(plain) });
  if (!compare) return { step, tool, plain };
  expect.soft(view(tool), step).toEqual(view(plain));
  expect
    .soft(
      tool.out.split('\n').filter((l) => GUARD.test(l)),
      `${step}: guard`,
    )
    .toEqual([]);
  return { step, tool, plain };
}

export function record(dir: string, what: unknown) {
  appendFileSync(join(dir, 'seen.jsonl'), `${JSON.stringify(what)}\n`);
}

/** The files, a first comparison that makes the store, each step's edits followed by a comparison, and one more comparison with nothing changed. */
export async function history(
  name: string,
  files: Files,
  steps: readonly (readonly Edit[])[],
  o: { test?: InlineConfig; compare?: boolean } = {},
): Promise<Seen[]> {
  const dir = project(name, files);
  const seen = [await same(dir, 'first', o.test, o.compare)];
  for (const [i, step] of steps.entries()) {
    for (const e of step) edit(dir, e);
    seen.push(await same(dir, `edit ${i + 1}`, o.test, o.compare));
  }
  seen.push(await same(dir, 'again', o.test, o.compare));
  return seen;
}
