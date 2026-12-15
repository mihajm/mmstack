import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
  createServer,
  minifySync,
  type Plugin,
  type ViteDevServer,
} from 'vite';
import { parse } from './parse';
import {
  apply,
  deletions,
  dropComments,
  dropKeptAlone,
  formatted,
  FORMATS,
  KEPT_COMMENTS,
  keptPlaces,
  mutations,
  pick,
  sample,
  seeded,
  stripImports,
  stripTypeOnlyImports,
  stripTypeReExports,
  seedOf,
  type Change,
  type Deletion,
  type Edit,
} from './written.pipeline.changes';
import { hash, writer } from './written';

const ROOT = join(import.meta.dirname, '../../../..');
const ALL = process.env['ALIBI_LAW'] === 'all';
const OUT = process.env['ALIBI_LAW_OUT'];
const PER_FILE = 20;
const SINGLE_DELETIONS = ALL ? Infinity : 6;

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sources(path));
    else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts'))
      out.push(path);
  }
  return out;
}

const AT = '@';
const FIXTURES: Record<string, string> = {
  'only-type-import.ts': `import type { Tree } from './model/lang';\nconst t: Tree | undefined = undefined;\nconsole.log(t);\n`,
  'only-type-export.ts': `const a = 1;\nconsole.log(a);\nexport type { Tree } from './model/lang';\n`,
  'packages/dnd/src/lib/testing/law-fixture-elided-import.ts': `import type { DragSession } from '../session';\nlet x: DragSession | undefined;\nexport { x };\n`,
  'type-only-import-specifiers.ts': `import { type Tree, type Expr } from './model/lang';\nexport const k = 1;\n`,
  'packages/dnd/src/lib/testing/law-fixture-type-import.ts': `import { type DragSession } from '../session';\nexport const k = 1;\n`,
  'class-members.ts': [
    'abstract class Base<T> implements Iterable<T> {',
    '  declare d: number;',
    '  [k: string]: unknown;',
    '  abstract m(): void;',
    '  abstract f: number;',
    '  abstract accessor g: number;',
    '  o(a: string): void;',
    '  o(a?: unknown) {',
    '    return a;',
    '  }',
    '  protected readonly p?: number = 1;',
    '  public q!: string;',
    '  *[Symbol.iterator](): Iterator<T> {}',
    '}',
    'export class Derived extends Base<number> {',
    '  override m(): void {}',
    '  f = 1;',
    '  accessor g = 2;',
    '}',
    '',
  ].join('\n'),
  'type-specifier-re-export.ts': `export { type Tree } from './model/lang';\nexport const k = 1;\n`,
  'decorated.ts': [
    'function d(..._: unknown[]) {',
    '  return (..._x: unknown[]) => undefined;',
    '}',
    'class Service {}',
    '@d()',
    'class A {',
    '  constructor(private readonly s: Service, n: number) {',
    '    console.log(n);',
    '  }',
    '  @d() m(x: string): number {',
    '    return x.length + this.f.length;',
    '  }',
    "  @d() f: string = '';",
    '}',
    'export { A };',
    '',
  ].join('\n'),
  'kept-comments.ts': [
    `/** ${AT}vitest-environment node */`,
    'const f = () => 1;',
    `export const a = /* ${AT}__PURE__ */ f();`,
    `export const b = /* #__PURE__ */ f();`,
    `export const c = /* ${AT}__NO_SIDE_EFFECTS__ */ () => 2;`,
    `// alibi-always-run`,
    'export const d = f() as number;',
    '',
  ].join('\n'),
};
const FIXTURE_DIR = join(ROOT, 'packages/alibi/src/lib/law-fixtures');

type File = { path: string; text: string; made: boolean };

// The sample is drawn from the committed files so that files other work adds do not shift it.
function tracked(): string[] {
  return execFileSync('git', ['ls-files', '-z', 'packages'], {
    cwd: ROOT,
    encoding: 'utf8',
  })
    .split('\0')
    .filter((path) => /\.tsx?$/.test(path) && !path.endsWith('.d.ts'))
    .map((path) => join(ROOT, path))
    .sort();
}

function files(): File[] {
  const chosen = ALL
    ? sources(join(ROOT, 'packages')).sort()
    : tracked().filter((_, index) => index % 25 === 0);
  const real = chosen.map((path) => ({
    path,
    text: readFileSync(path, 'utf8'),
    made: false,
  }));
  const made = Object.entries(FIXTURES).map(([name, text]) => ({
    path: name.startsWith('packages/')
      ? join(ROOT, name)
      : join(FIXTURE_DIR, name),
    text,
    made: true,
  }));
  return [...real, ...made];
}

let server: ViteDevServer;
let oxc: Plugin;

async function emit(path: string, text: string): Promise<string> {
  const hook = oxc.transform as unknown as
    | ((
        this: unknown,
        code: string,
        id: string,
      ) => Promise<{ code: string } | undefined>)
    | {
        handler: (
          this: unknown,
          code: string,
          id: string,
        ) => Promise<{ code: string } | undefined>;
      };
  const run = typeof hook === 'function' ? hook : hook.handler;
  try {
    const result = await run.call(
      { environment: server.environments['ssr'], warn: () => undefined },
      text,
      path,
    );
    if (!result) return 'not transformed';
    const printed = minifySync(path, result.code, {
      compress: false,
      mangle: false,
    });
    return printed.errors.length
      ? `print error: ${printed.errors[0]?.message}`
      : printed.code;
  } catch (error) {
    return `transform error: ${String((error as Error).message)
      .split('\n')
      .slice(0, 3)
      .join(' ')}`;
  }
}

function h(path: string, text: string): string | undefined {
  const parsed = parse(path, text);
  return (
    parsed && hash(writer(parsed).written(parsed.program, { bodies: true }))
  );
}

type Seen = { h: string; e: string };
type Case = {
  file: File;
  family: string;
  kind: string;
  text: string;
  tags: string[];
  before: Seen;
  after: Seen;
  without: (tag: string) => string;
};

type Exception = {
  rule: string;
  explains: (c: Case) => boolean;
  used: number;
  example?: string;
};

const EXCEPTIONS: Exception[] = [
  {
    rule: 'a kept comment is written; the pipeline prints no comment',
    explains: (c) => c.tags.includes('kept-comment'),
    used: 0,
  },
  {
    rule: 'in a decorated class the types a compiler reads are written; emitDecoratorMetadata is off',
    explains: (c) =>
      c.tags.includes('kept-type') &&
      h(c.file.path, c.without('kept-type')) === c.before.h,
    used: 0,
  },
  {
    rule: 'a type specifier of an export with a source is written; the pipeline drops the declaration',
    explains: (c) =>
      h(c.file.path, stripTypeReExports(c.file.path, c.file.text)) ===
      h(c.file.path, stripTypeReExports(c.file.path, c.text)),
    used: 0,
  },
  {
    rule: 'the type specifiers of an import that has only type specifiers are written; with verbatimModuleSyntax the pipeline emits the same bare import for any of them',
    explains: (c) =>
      !NON_VERBATIM.has(relative(ROOT, c.file.path)) &&
      h(c.file.path, stripTypeOnlyImports(c.file.path, c.file.text)) ===
        h(c.file.path, stripTypeOnlyImports(c.file.path, c.text)),
    used: 0,
  },
  {
    rule: 'an import the pipeline elides because the file is compiled without verbatimModuleSyntax',
    explains: (c) =>
      NON_VERBATIM.has(relative(ROOT, c.file.path)) &&
      h(c.file.path, stripImports(c.file.path, c.file.text)) ===
        h(c.file.path, stripImports(c.file.path, c.text)),
    used: 0,
  },
];

// Files no referenced tsconfig includes, so vite's oxc compiles them without verbatimModuleSyntax.
const NON_VERBATIM = new Set([
  'packages/alibi-angular/tsdown.config.ts',
  'packages/alibi-angular/vite.config.ts',
  'packages/alibi/vite.config.ts',
  'packages/dnd/src/lib/testing/law-fixture-elided-import.ts',
  'packages/dnd/src/lib/testing/law-fixture-type-import.ts',
  'packages/mesh/protocol/tsdown.config.ts',
  'packages/mesh/protocol/vite.config.ts',
  'packages/translate-tools/tsdown.config.ts',
  'packages/translate-tools/vite.config.ts',
  'packages/dnd/src/lib/testing/browser.ts',
  'packages/dnd/src/lib/testing/drag-session.ts',
  'packages/dnd/src/lib/testing/fixtures/canvas-containers.ts',
  'packages/dnd/src/lib/testing/fixtures/canvas-controller.ts',
  'packages/dnd/src/lib/testing/fixtures/canvas-store.ts',
  'packages/dnd/src/lib/testing/fixtures/core.ts',
  'packages/dnd/src/lib/testing/fixtures/features.ts',
  'packages/dnd/src/lib/testing/fixtures/placement-grid.ts',
  'packages/dnd/src/lib/testing/fixtures/pointer-engine.ts',
  'packages/dnd/src/lib/testing/fixtures/pointer-sortable.ts',
  'packages/dnd/src/lib/testing/fixtures/sortable-indicator.ts',
  'packages/dnd/src/lib/testing/fixtures/touch-dnd.ts',
  'packages/dnd/src/lib/testing/fixtures/tree-sortable.ts',
  'packages/dnd/src/lib/testing/fixtures/wrap-grid.ts',
  'packages/dnd/src/lib/testing/reactivity.ts',
  'packages/primitives/core/src/lib/semantics/testing/resolution-arbitraries.ts',
  'packages/primitives/core/src/lib/semantics/testing/sensitive-adapter.ts',
  'packages/primitives/core/src/lib/semantics/testing/sensitive-language.ts',
  'packages/primitives/core/src/lib/concurrent/testing/transaction-journal-model.ts',
  'packages/primitives/core/src/lib/concurrent/testing/transaction-journal-oracle.ts',
  'packages/primitives/core/src/lib/concurrent/testing/transaction-journal-paths-model.ts',
  'packages/primitives/core/src/lib/concurrent/testing/transaction-journal-paths-oracle.ts',
  'packages/primitives/core/src/lib/concurrent/testing/transaction-journal-paths-properties.ts',
  'packages/primitives/core/src/lib/concurrent/testing/transaction-journal-properties.ts',
  'packages/primitives/core/src/lib/semantics/testing/sensitive-oracle.ts',
  'packages/resource/src/lib/util/testing/fake-locks.ts',
  'packages/resource/src/lib/util/testing/mock-resource.ts',
  'packages/resource/src/lib/util/testing/persist-harness.ts',
]);
const ELISION_PROBE = 'import { A } from "./zz";\nlet x: A;\nexport { x };\n';

function lines(text: string): string[] {
  return text.split('\n');
}

function cutLines(a: string, b: string): [string, string] {
  const x = lines(a);
  const y = lines(b);
  let head = 0;
  while (head < x.length && head < y.length && x[head] === y[head]) head++;
  let tail = 0;
  while (
    tail < x.length - head &&
    tail < y.length - head &&
    x[x.length - 1 - tail] === y[y.length - 1 - tail]
  )
    tail++;
  const show = (all: string[]) =>
    all
      .slice(
        Math.max(0, head - 1),
        Math.min(all.length, Math.max(head + 1, all.length - tail + 1)),
      )
      .slice(0, 20)
      .map(
        (line, index) =>
          `${String(Math.max(0, head - 1) + index + 1).padStart(5)} | ${line}`,
      )
      .join('\n');
  return [show(x), show(y)];
}

function cutText(a: string, b: string): [string, string] {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  )
    tail++;
  const from = Math.max(0, head - 160);
  return [
    a.slice(from, Math.min(a.length, a.length - tail + 160)),
    b.slice(from, Math.min(b.length, b.length - tail + 160)),
  ];
}

function describeCase(c: Case, verdict: string): string {
  const [textBefore, textAfter] = cutLines(c.file.text, c.text);
  const [emitBefore, emitAfter] = cutText(c.before.e, c.after.e);
  return [
    `${verdict}: ${relative(ROOT, c.file.path)} family=${c.family} change=${c.kind}`,
    `h before ${c.before.h.slice(0, 12)} after ${c.after.h.slice(0, 12)}; emit ${c.before.e === c.after.e ? 'equal' : 'differs'}`,
    '--- text before',
    textBefore,
    '--- text after',
    textAfter,
    '--- emit before',
    emitBefore,
    '--- emit after',
    emitAfter,
  ].join('\n');
}

type Count = {
  applied: number;
  leftOut: number;
  noChange: number;
  both: number;
  excepted: number;
  broken: number;
  hashOnly: number;
};
const stats: Record<string, Count> = {};
const failures: string[] = [];
const bothExamples: string[] = [];
const leftOutExamples: string[] = [];

function count(key: string): Count {
  return (stats[key] ??= {
    applied: 0,
    leftOut: 0,
    noChange: 0,
    both: 0,
    excepted: 0,
    broken: 0,
    hashOnly: 0,
  });
}

type Expect = 'same' | 'kept' | 'moves';

async function judge(
  file: File,
  before: Seen,
  change: {
    family: string;
    kind: string;
    text: string | undefined;
    tags: string[];
    without?: (tag: string) => string;
    lazy?: boolean;
  },
  expect: Expect,
): Promise<void> {
  const tally = count(`${change.family} ${change.kind}`);
  const afterH =
    change.text === undefined ? undefined : h(file.path, change.text);
  if (change.text === undefined || afterH === undefined) {
    tally.leftOut++;
    if (leftOutExamples.length < 40 && change.family !== 'other') {
      const reason =
        change.text === undefined ? 'edits overlap' : 'does not parse';
      const shown =
        change.text === undefined ? ['', ''] : cutLines(file.text, change.text);
      leftOutExamples.push(
        `${reason}: ${relative(ROOT, file.path)} ${change.family} ${change.kind}\n${shown[0]}\n---\n${shown[1]}`,
      );
    }
    return;
  }
  if (change.lazy && expect === 'kept' && afterH !== before.h) {
    tally.hashOnly++;
    return;
  }
  const text = change.text;
  const c: Case = {
    file,
    family: change.family,
    kind: change.kind,
    text,
    tags: change.tags,
    before,
    after: { h: afterH, e: await emit(file.path, text) },
    without: change.without ?? (() => text),
  };
  const sameH = c.after.h === before.h;
  const sameE = c.after.e === before.e;
  if (expect === 'moves' && sameE && sameH) {
    tally.noChange++;
    return;
  }
  if (sameH && !sameE) {
    tally.broken++;
    failures.push(describeCase(c, 'SOUND (same hash, different emit)'));
    return;
  }
  if (expect === 'kept' && sameH) {
    tally.broken++;
    failures.push(describeCase(c, 'KEPT COMMENT NOT WRITTEN (same hash)'));
    return;
  }
  if (!sameH && sameE) {
    const row = EXCEPTIONS.find((exception) => exception.explains(c));
    if (row) {
      row.used++;
      row.example ??= `${relative(ROOT, file.path)} ${change.family} ${change.kind}`;
      tally.excepted++;
      return;
    }
    if (expect === 'moves') {
      tally.noChange++;
      tally.broken++;
      failures.push(
        describeCase(
          c,
          'PRECISE (same emit, different hash, no exception), emit unchanged',
        ),
      );
      return;
    }
    tally.broken++;
    failures.push(
      describeCase(c, 'PRECISE (same emit, different hash, no exception)'),
    );
    return;
  }
  if (!sameH && !sameE && expect === 'same') {
    tally.both++;
    if (bothExamples.length < 30)
      bothExamples.push(
        describeCase(c, 'BOTH CHANGED (the change was not neutral)'),
      );
    return;
  }
  tally.applied++;
}

function report(title: string): string {
  const rows = Object.entries(stats)
    .filter(([key]) => key.startsWith(title) || title === '')
    .map(
      ([key, c]) =>
        `${key.padEnd(34)} applied ${c.applied} leftOut ${c.leftOut} noChange ${c.noChange} both ${c.both} excepted ${c.excepted} broken ${c.broken} hashOnly ${c.hashOnly}`,
    );
  return rows.join('\n');
}

function put(at: number, text: string): Edit {
  return { start: at, end: at, text };
}

const corpus = files();

beforeAll(async () => {
  server = await createServer({
    root: ROOT,
    configFile: false,
    server: { middlewareMode: true, ws: false, watch: null },
    appType: 'custom',
    logLevel: 'error',
    oxc: { target: 'node22' },
  });
  const found = server.environments['ssr']?.plugins.find(
    (plugin) => plugin.name === 'vite:oxc',
  );
  if (!found) throw new Error('the ssr environment has no vite:oxc plugin');
  oxc = found;
});

afterAll(async () => {
  await server?.close();
  if (OUT) {
    const exceptions = EXCEPTIONS.map(({ rule, used, example }) => ({
      rule,
      used,
      example,
    }));
    writeFileSync(
      OUT,
      JSON.stringify(
        {
          files: corpus.length,
          stats,
          exceptions,
          failures,
          bothExamples,
          leftOutExamples,
        },
        null,
        1,
      ),
    );
  }
});

const LIMIT = ALL ? 3_600_000 : 60_000;

describe('the written form against the pipeline', () => {
  it(
    'formatting, comments and types change neither the hash nor the emit',
    async () => {
      for (const file of corpus) {
        const beforeH = h(file.path, file.text);
        if (beforeH === undefined) {
          count('file does not parse').leftOut++;
          continue;
        }
        const before = { h: beforeH, e: await emit(file.path, file.text) };
        const random = seeded(seedOf(relative(ROOT, file.path), 1));
        const elides = !(await emit(file.path, ELISION_PROBE)).includes(
          'import',
        );
        if (elides !== NON_VERBATIM.has(relative(ROOT, file.path))) {
          failures.push(
            `CENSUS: ${relative(ROOT, file.path)} is ${elides ? '' : 'not '}compiled without verbatimModuleSyntax; the list says otherwise`,
          );
        }
        for (let index = 0; index < FORMATS.length; index++) {
          const text = await formatted(file.path, file.text, index);
          await judge(
            file,
            before,
            {
              family: 'format',
              kind: String.fromCharCode(65 + index),
              text,
              tags: [],
            },
            'same',
          );
        }
        const dropped = dropComments(file.path, file.text);
        if (dropped)
          await judge(
            file,
            before,
            { ...dropped, text: apply(file.text, dropped.edits) },
            'same',
          );
        for (const kept of dropKeptAlone(file.path, file.text)) {
          await judge(
            file,
            before,
            { ...kept, text: apply(file.text, kept.edits) },
            'kept',
          );
        }
        for (const { place, at } of keptPlaces(file.path, file.text, random)) {
          for (const comment of KEPT_COMMENTS) {
            const text = apply(file.text, [
              put(at, at === 0 ? `${comment}\n` : `${comment} `),
            ]);
            await judge(
              file,
              before,
              {
                family: 'comments',
                kind: `insert-kept ${place}`,
                text,
                tags: ['kept-comment'],
                lazy: !ALL && comment !== KEPT_COMMENTS[0],
              },
              'kept',
            );
            if (
              h(file.path, text) !== undefined &&
              h(
                file.path,
                apply(text, [
                  { start: at, end: at + comment.length, text: ' ' },
                ]),
              ) !== beforeH
            ) {
              count(`comments insert-kept ${place}`).broken++;
              failures.push(
                `KEPT COMMENT NOT REMOVED: ${relative(ROOT, file.path)} ${place} ${comment}`,
              );
            }
          }
        }
        await types(file, before, random);
      }
      if (ALL) {
        const seen = new Set(corpus.map((file) => relative(ROOT, file.path)));
        for (const path of NON_VERBATIM)
          if (!seen.has(path))
            failures.push(`CENSUS: ${path} is listed but is not a source file`);
      }
      console.log(`files ${corpus.length}\n${report('')}`);
      if (bothExamples.length)
        console.log(bothExamples.slice(0, 5).join('\n\n'));
      expect(
        failures.slice(0, 10).join('\n\n'),
        `${failures.length} failures`,
      ).toBe('');
    },
    LIMIT,
  );

  it(
    'every other change moves the emit and the hash together',
    async () => {
      const start = failures.length;
      for (const file of corpus) {
        const beforeH = h(file.path, file.text);
        if (beforeH === undefined) continue;
        const before = { h: beforeH, e: await emit(file.path, file.text) };
        const random = seeded(seedOf(relative(ROOT, file.path), 4));
        for (const change of sample(
          mutations(file.path, file.text),
          PER_FILE,
          random,
        )) {
          let text: string | undefined;
          try {
            text = apply(file.text, change.edits);
          } catch {
            text = undefined;
          }
          await judge(file, before, { ...change, text }, 'moves');
        }
      }
      console.log(report('other'));
      const mine = failures.slice(start);
      expect(mine.slice(0, 10).join('\n\n'), `${mine.length} failures`).toBe(
        '',
      );
    },
    LIMIT,
  );
});

async function types(
  file: File,
  before: Seen,
  random: () => number,
): Promise<void> {
  const all = deletions(file.path, file.text);
  const parses = (edits: Edit[]) =>
    parse(file.path, apply(file.text, edits)) !== undefined;
  const good: Deletion[] = [];
  for (const deletion of all) {
    const key = `types ${deletion.cls} parse`;
    if (parses(deletion.edits)) {
      good.push(deletion);
      count(key).applied++;
    } else count(key).leftOut++;
  }
  const combined = (
    chosen: Deletion[],
    kind: string,
  ): Change & { without: (tag: string) => string } => ({
    family: 'types',
    kind,
    edits: chosen.flatMap((deletion) => deletion.edits),
    tags: [...new Set(chosen.flatMap((deletion) => deletion.tags))],
    without: (tag) =>
      apply(
        file.text,
        chosen.filter((d) => !d.tags.includes(tag)).flatMap((d) => d.edits),
      ),
  });
  const classes = [...new Set(good.map((deletion) => deletion.cls))].sort();
  for (const cls of classes) {
    const mine = good.filter((deletion) => deletion.cls === cls);
    for (const deletion of pick(mine, SINGLE_DELETIONS, random)) {
      const change = combined([deletion], `${cls} alone`);
      await judge(
        file,
        before,
        { ...change, text: apply(file.text, change.edits) },
        'same',
      );
    }
    if (mine.length > 1) {
      const change = combined(mine, `${cls} together`);
      await judge(
        file,
        before,
        { ...change, text: safely(file.text, change.edits) },
        'same',
      );
    }
  }
  if (classes.length > 1) {
    const change = combined(good, 'all classes');
    await judge(
      file,
      before,
      { ...change, text: safely(file.text, change.edits) },
      'same',
    );
  }
}

function safely(text: string, edits: Edit[]): string | undefined {
  try {
    return apply(text, edits);
  } catch {
    return undefined;
  }
}

describe('a type-only import or export alone', () => {
  it(
    'keeps the file a module in the emit, as the writing keeps sourceType',
    async () => {
      const path = join(FIXTURE_DIR, 'only-type-import.ts');
      const text = FIXTURES['only-type-import.ts'] as string;
      const without = text.slice(text.indexOf('\n') + 1);
      expect(await emit(path, text)).toBe(
        `${await emit(path, without)}export{};`,
      );
      expect(h(path, text)).not.toBe(h(path, without));
    },
    LIMIT,
  );
});

describe('a type specifier of an export with a source', () => {
  it(
    'writes unlike the same export with no specifier, as the pipeline loads only the second',
    async () => {
      const path = join(FIXTURE_DIR, 'type-specifier-re-export.ts');
      const text = FIXTURES['type-specifier-re-export.ts'] as string;
      const empty = text.replace('{ type Tree }', '{}');
      expect(await emit(path, text)).not.toBe(await emit(path, empty));
      expect(h(path, text)).not.toBe(h(path, empty));
    },
    LIMIT,
  );
});

describe('the exception table', () => {
  it('has no row that no change needed', () => {
    console.log(
      EXCEPTIONS.map((e) => `${e.used} ${e.rule} (${e.example})`).join('\n'),
    );
    const stale = EXCEPTIONS.filter((exception) => exception.used === 0).map(
      (exception) => exception.rule,
    );
    expect(stale, 'an exception no file needs').toEqual([]);
  });
});

describe('an import whose specifiers are all type-only', () => {
  it(
    'writes unlike the same import with no specifier where the file is compiled without verbatimModuleSyntax',
    async () => {
      const name = 'packages/dnd/src/lib/testing/law-fixture-type-import.ts';
      const path = join(ROOT, name);
      const text = FIXTURES[name] as string;
      const empty = text.replace('{ type DragSession }', '{}');
      expect(NON_VERBATIM.has(name)).toBe(true);
      expect(await emit(path, text)).not.toBe(await emit(path, empty));
      expect(h(path, text)).not.toBe(h(path, empty));
    },
    LIMIT,
  );
});
