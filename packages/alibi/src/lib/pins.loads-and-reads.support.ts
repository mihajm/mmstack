import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { Writable } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import { expect } from 'vitest';
import {
  createVitest,
  type InlineConfig,
  type JsonTestResults,
} from 'vitest/node';
import {
  edit,
  project,
  type Edit,
  type Files,
} from './pins.shared-state.support';
import type * as Plugin from './plugin';
import type * as RunModule from './run';

const PLUGIN =
  process.env['ALIBI_PINS_PLUGIN'] ?? resolve(import.meta.dirname, 'plugin.ts');

const { alibi } = (await import(PLUGIN)) as typeof Plugin;
const { Session } = (await import(
  resolve(dirname(PLUGIN), 'run.ts')
)) as typeof RunModule;

export type Test = { status: string; messages: string[] };

/** What a run reported, every file the run writes kept beside the project so its folder is not changed. */
export type View = {
  code: number | string | undefined;
  totals: Record<string, number | boolean>;
  tests: Record<string, Test>;
  errors: string[];
  junit: string[];
};

export type Run = View & {
  out: string;
  /** How many imports the tool's run asked the pipeline about. */
  asked: number | undefined;
};

export type Seen = { step: string; tool: Run; plain: Run };

/** A change to the project: a text edit, or a function of its folder. */
export type Change = Edit | ((dir: string) => void);

/** Points `path` at `to` (the link's own text), replacing a link that is there by a rename. */
export const link =
  (path: string, to: string) =>
  (dir: string): void => {
    const at = join(dir, path);
    mkdirSync(dirname(at), { recursive: true });
    const next = `${at}.next-link`;
    symlinkSync(to, next);
    renameSync(next, at);
  };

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

const unescape = (s: string) =>
  s
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

/** The junit report's suites and cases with their counts and the first line of each failure, no times. */
function junitOf(dir: string, path: string): string[] {
  const xml = readFileSync(path, 'utf8')
    .replace(/<system-(out|err)>[\s\S]*?<\/system-\1>/g, '')
    .replace(/<properties>[\s\S]*?<\/properties>/g, '');
  const out: string[] = [];
  const attr = (tag: string, name: string) =>
    unescape(new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1] ?? '');
  for (const m of xml.matchAll(
    /<(testsuites|testsuite|testcase|failure|error|skipped)\b[^>]*>/g,
  )) {
    const tag = m[0];
    const kind = m[1]!;
    if (kind === 'testsuites' || kind === 'testsuite')
      out.push(
        [
          kind,
          attr(tag, 'name').replace(dir, '<dir>'),
          ...['tests', 'failures', 'errors', 'skipped'].map(
            (a) => `${a}=${attr(tag, a)}`,
          ),
        ].join(' '),
      );
    else if (kind === 'testcase')
      out.push(
        `  case ${attr(tag, 'classname').replace(dir, '<dir>')} > ${attr(tag, 'name')}`,
      );
    else
      out.push(
        `    ${kind} ${attr(tag, 'message').split('\n')[0]!.replace(dir, '<dir>')}`,
      );
  }
  return out;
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
  const json = `${dir}.r${n}.json`;
  const junit = `${dir}.r${n}.xml`;
  const exitCode = process.exitCode;
  process.exitCode = undefined;
  const v = await createVitest(
    {
      root: dir,
      config: false,
      watch: false,
      reporters: ['default', 'json', 'junit'],
      outputFile: { json, junit },
    },
    {
      plugins: o.plugin === false ? [] : [alibi()],
      cacheDir: `${dir}.vite${n}`,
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
  let asked: number | undefined;
  try {
    await v.start([]);
  } finally {
    if (o.plugin !== false) asked = Session.of(v).timings[0]?.parts['asked'];
    await v.close();
    code = process.exitCode;
    process.exitCode = exitCode;
  }
  return {
    ...testsOf(dir, json),
    junit: junitOf(dir, junit),
    code,
    errors: errorsOf(out),
    out,
    asked,
  };
}

export const view = (r: Run): View => ({
  code: r.code,
  totals: r.totals,
  tests: r.tests,
  errors: r.errors,
  junit: r.junit,
});

const GUARD = /guard/i;

function record(dir: string, what: unknown) {
  appendFileSync(`${dir}.seen.jsonl`, `${JSON.stringify(what)}\n`);
}

/** A tool run and a plain run of the same files: states, first message lines, totals, junit, errors, exit code. */
export async function same(
  dir: string,
  step: string,
  test?: InlineConfig,
  o: { guard?: boolean; compare?: (step: string) => boolean } = {},
): Promise<Seen> {
  const tool = await go(dir, { test });
  const plain = await go(dir, { plugin: false, test });
  record(dir, { step, tool: view(tool), plain: view(plain), out: tool.out });
  if (o.compare?.(step) === false) return { step, tool, plain };
  const { errors: toolErrors, ...toolView } = view(tool);
  const { errors: plainErrors, ...plainView } = view(plain);
  expect.soft(toolView, step).toEqual(plainView);
  if (o.guard !== true) {
    expect.soft(toolErrors, `${step}: errors`).toEqual(plainErrors);
    expect
      .soft(
        tool.out.split('\n').filter((l) => GUARD.test(l)),
        `${step}: guard`,
      )
      .toEqual([]);
  }
  return { step, tool, plain };
}

/** The files, changes made before the first run, a comparison per step, and one more with nothing changed. */
export async function changes(
  name: string,
  files: Files,
  steps: readonly (readonly Change[])[],
  o: {
    test?: InlineConfig;
    before?: readonly ((dir: string) => void)[];
    guard?: boolean;
    /** Whether a step's tool run is compared with its plain run; every step is when not given. */
    compare?: (step: string) => boolean;
  } = {},
): Promise<Seen[]> {
  const dir = project(name, files);
  for (const b of o.before ?? []) b(dir);
  const seen = [await same(dir, 'first', o.test, o)];
  for (const [i, step] of steps.entries()) {
    for (const c of step)
      if (typeof c === 'function') c(dir);
      else edit(dir, c);
    seen.push(await same(dir, `edit ${i + 1}`, o.test, o));
  }
  seen.push(await same(dir, 'again', o.test, o));
  return seen;
}
