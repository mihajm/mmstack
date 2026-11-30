import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Plugin } from 'vite';
import { genProgram, editProgram } from './model/gen';
import type { Program } from './model/lang';
import { comparableWithVitest } from './model/real';
import { alibi } from './plugin';
import {
  ALL,
  SCRATCH,
  WORKTREE,
  copyPackage,
  freshDir,
  orphans,
  projectDir,
  runOnce,
  twice,
  writeText,
  writeToy,
  type Twice,
} from './record.support';

const PAIRS = ALL ? 3 : 1;
const PROGRAMS = ALL ? 3000 : 300;
const LOG = join(SCRATCH, 'same.jsonl');
const SPOIL = process.env['ALIBI_RECORD_SPOIL'];

vi.setConfig({ testTimeout: ALL ? 3_600_000 : 600_000 });

const spoiled = (): Plugin[] => {
  if (SPOIL !== 'result') return [];
  return [
    {
      name: 'spoil',
      enforce: 'post',
      transform(code, id) {
        if (!/\.spec\.(ts|mjs)$/.test(id) || !code.includes('toBe(')) return;
        return { code: code.replace('toBe(', 'not.toBe('), map: null };
      },
    },
  ];
};

const marked = () => [alibi({ internalRecordOnly: true }), ...spoiled()];

/** Tests whose result may depend on the text of a function: listed, not counted. */
const TEXT_OF_A_FUNCTION = new Set<string>();

const oneCallee = (text: string) =>
  SPOIL === 'wide'
    ? text.replace(/\(intermediate value\).*$/, '')
    : text.replace(/(?:\(intermediate value\)){2,}/g, '(intermediate value)');

/**
 * The named difference of a function literal that is the callee object: V8
 * prints one `(intermediate value)` per statement of its body. Allowed only
 * where the two results are equal once each run of them is written once.
 */
function calleeText(
  plain: Map<string, string>,
  marked: Map<string, string>,
): Set<string> {
  const out = new Set<string>();
  for (const [k, v] of plain) {
    const w = marked.get(k);
    if (w !== undefined && w !== v && oneCallee(w) === oneCallee(v)) out.add(k);
  }
  return out;
}

function judge(name: string, t: Twice, soft?: string[]) {
  const named = calleeText(t.plain.tests, t.marked.tests);
  const counted = t.differences.filter(
    (d) =>
      ![...TEXT_OF_A_FUNCTION].some((x) => d.includes(x)) &&
      ![...named].some((k) => d.startsWith(`tests ${k}: plain `)),
  );
  appendFileSync(
    LOG,
    `${JSON.stringify({
      at: new Date().toISOString(),
      name,
      pairs: PAIRS,
      tests: t.plain.tests.size,
      suites: t.plain.suites.size,
      modules: t.plain.modules.size,
      metas: t.marked.metas,
      moduleErrors: [...t.plain.modules]
        .filter(([, v]) => v !== '[]')
        .slice(0, 3),
      differences: t.differences,
      calleeText: named.size,
      counted: counted.length,
      plainMs: Math.round(t.plainMs),
      markedMs: Math.round(t.markedMs),
      load: t.load,
      orphans: orphans().map((l) => l.trim().split(/\s+/)[0]),
    })}\n`,
  );
  expect(t.plain.tests.size).toBeGreaterThan(0);
  expect(
    t.marked.metas,
    `${name}: the marked run recorded nothing`,
  ).toBeGreaterThan(0);
  if (soft) soft.push(...counted.map((d) => `${name}: ${d}`));
  else
    expect(
      counted.slice(0, 20),
      `${name}: ${counted.length} differences`,
    ).toEqual([]);
}

describe('the allowance for the text V8 gives a function literal callee', () => {
  const e = (m: string) => `failed ${JSON.stringify([`TypeError: ${m}`])}`;
  const one = '(intermediate value).m is not a function';
  const two = '(intermediate value)(intermediate value).m is not a function';
  it('allows a message that differs only there, and nothing else', () => {
    const plain = new Map([
      ['only that', e(one)],
      ['another text', e(one)],
      ['both', e(one)],
      ['another state', e(one)],
      ['same', e(one)],
    ]);
    const marked = new Map([
      ['only that', e(two)],
      ['another text', e('(intermediate value).n is not a function')],
      [
        'both',
        e('(intermediate value)(intermediate value).n is not a function'),
      ],
      ['another state', `passed ${JSON.stringify([`TypeError: ${two}`])}`],
      ['same', e(one)],
    ]);
    expect([...calleeText(plain, marked)]).toEqual(['only that']);
  });
});

describe('the recorder changes no result', () => {
  for (const pkg of ['packages/mesh/protocol', 'packages/translate-tools'])
    it(`${pkg}: plain and with the plugin`, async () => {
      const root = copyPackage(pkg, freshDir('same'));
      const t = await twice(
        {
          root,
          include: ['src/**/*.spec.ts'],
          passWithNoTests: true,
          limitMs: 300_000,
        },
        marked,
        join(SCRATCH, 'cache', pkg.replace(/\W/g, '_')),
        PAIRS,
      );
      judge(pkg, t);
    });

  it("alibi's own package: the model's suite and the plain specs", async () => {
    const root = copyPackage('packages/alibi', freshDir('same'));
    const t = await twice(
      {
        root,
        include: ALL
          ? ['src/lib/model/*.spec.ts', 'src/lib/*.spec.ts']
          : [
              'src/lib/model/check.model.spec.ts',
              'src/lib/model/wrong-reports.model.spec.ts',
              'src/lib/model/soundness.model.spec.ts',
              'src/lib/sourcemap.spec.ts',
              'src/lib/summary.spec.ts',
              'src/lib/tree.spec.ts',
            ],
        exclude: [
          'src/lib/model/real-*.spec.ts',
          'src/lib/*.oracle.spec.ts',
          'src/lib/instrument.behavior.spec.ts',
          'src/lib/plugin.spec.ts',
          'src/lib/recording.spec.ts',
          'src/lib/written.pipeline.spec.ts',
          'src/lib/record.*.spec.ts',
          'src/lib/tree.model.parity.spec.ts',
        ],
        limitMs: ALL ? 1_800_000 : 300_000,
        ...(ALL ? {} : { env: { ALIBI_SEEDS: '30' } }),
      },
      marked,
      join(SCRATCH, 'cache', 'alibi-own'),
      PAIRS,
    );
    judge('packages/alibi', t);
  });

  it(`the model's random programs (${PROGRAMS}) and its value-by-construct matrix, printed as spec files`, async () => {
    const programs: { name: string; p: Program }[] = [];
    const left: Record<string, number> = {};
    for (let seed = 0; programs.length < PROGRAMS; seed++) {
      const o = { fragment: seed % 4 === 3 ? 'any' : 'direct' } as const;
      const p0 = genProgram(seed, o);
      for (const [kind, given] of [
        ['as generated', p0],
        ['edited', editProgram(p0, seed * 31 + 1, o).p],
      ] as const) {
        const p: Program = { ...given, platform: 'vitest' };
        const why = comparableWithVitest(p);
        if (why === undefined)
          programs.push({ name: `seed ${seed} (${kind})`, p });
        else left[why] = (left[why] ?? 0) + 1;
      }
    }
    const matrix = captureMatrix();
    for (const [n, p] of (await matrix).entries())
      programs.push({ name: `matrix ${n}`, p: { ...p, platform: 'vitest' } });
    appendFileSync(
      LOG,
      `${JSON.stringify({ programs: programs.length, left })}\n`,
    );
    const found: string[] = [];
    for (const lenient of [false, true]) {
      const mine = programs.filter(
        (x) => x.p.config.includes('passWithNoTests') === lenient,
      );
      if (mine.length === 0) continue;
      const root = projectDir('toys');
      mine.forEach((x, n) => {
        writeToy(x.p, join(root, `p${n}`));
        writeText(join(root, `p${n}`, 'NAME'), x.name);
      });
      const t = await twice(
        {
          root,
          include: ['**/*.spec.mjs'],
          exclude: ['**/node_modules/**'],
          passWithNoTests: lenient,
          limitMs: ALL ? 1_800_000 : 300_000,
        },
        marked,
        join(SCRATCH, 'cache', `toys-${lenient}`),
        PAIRS,
      );
      judge(
        `toy programs (passWithNoTests ${lenient}, ${mine.length})`,
        t,
        found,
      );
    }
    expect(found.slice(0, 20), `${found.length} differences`).toEqual([]);
  });
});

/**
 * The programs the matrix spec hands to `runVitest`, captured by running
 * that spec with `./real` resolved to a stand-in that writes them down and
 * runs nothing.
 */
async function captureMatrix(): Promise<Program[]> {
  const dir = freshDir('matrix');
  const out = join(dir, 'programs.json');
  const shim = join(dir, 'real-shim.ts');
  const real = join(WORKTREE, 'packages/alibi/src/lib/model/real.ts');
  writeText(
    shim,
    [
      `import { writeFileSync } from 'node:fs';`,
      `export * from ${JSON.stringify(real)};`,
      `export const runVitest = (programs) => { writeFileSync(${JSON.stringify(out)}, JSON.stringify(programs)); return programs.flatMap((p) => p.specs.map(() => ({ fileError: false, tests: [] }))); };`,
    ].join('\n'),
  );
  const redirect: Plugin = {
    name: 'matrix-capture',
    enforce: 'pre',
    resolveId(source, importer) {
      if (
        source === './real' &&
        importer?.endsWith('real-matrix.model.spec.ts')
      )
        return shim;
      return undefined;
    },
  };
  await runOnce({
    root: join(WORKTREE, 'packages/alibi'),
    cacheDir: join(SCRATCH, 'cache', 'matrix'),
    include: ['src/lib/model/real-matrix.model.spec.ts'],
    plugins: [redirect],
    testNamePattern: 'and under vitest',
    limitMs: 120_000,
  });
  if (!existsSync(out))
    throw new Error('the matrix spec handed no program to runVitest');
  return JSON.parse(readFileSync(out, 'utf8')) as Program[];
}
