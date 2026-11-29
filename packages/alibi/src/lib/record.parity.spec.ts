import { appendFileSync, cpSync } from 'node:fs';
import { join } from 'node:path';
import { editProgram, genProgram } from './model/gen';
import {
  call,
  expectToBe,
  imp,
  set,
  decl,
  ex,
  func,
  get,
  mod,
  num,
  program,
  ref,
  ret,
  test,
  type Expr,
  type Program,
} from './model/lang';
import { comparableWithVitest } from './model/real';
import { RULES, Tree as ModelTree } from './model/units';
import * as shipped from './plugin';
import { relativeOnly, type Resolver } from './plugin';
import * as shippedRecording from './recording';
import {
  ALL,
  Ids,
  differ,
  SCRATCH,
  WORKTREE,
  freshDir,
  gaps,
  modelRecordings,
  orphans,
  projectDir,
  readText,
  realNorm,
  runOnce,
  suitePairs,
  toyResolver,
  toyTarget,
  writePrinted,
  writeText,
  type Gap,
} from './record.support';
import { inDomain } from './tree.parity.print';

const SEEDS = ALL ? 1500 : 150;
const EDITS = 2;
const LOG = join(SCRATCH, 'parity.jsonl');
const RULE = process.env['ALIBI_RECORD_RULE'];
const SPOIL = process.env['ALIBI_RECORD_SPOIL'];

vi.setConfig({ testTimeout: ALL ? 3_600_000 : 600_000 });

/** The tool's source copied under scratch with one rule of its recorder switched off, loaded from there. */
const EDITS_OF: Record<string, [file: string, from: string, to: string]> = {
  markerAtEntry: [
    'instrument.ts',
    "const offset = last ? at(last, 'end') : at(body, 'start') + 1;",
    "const offset = isNode(statements[0]) ? at(statements[0] as Node, 'end') : at(body, 'start') + 1;",
  ],
  loadWindowIsFileLevel: [
    'recorder.ts',
    '  if (s.loading > 0) return [s.file];\n',
    '',
  ],
  batches: [
    'runner.ts',
    'this.together = sets.map((s) => s.map((t) => this.order.get(t.id) ?? -1));',
    'this.together = [];',
  ],
  overlaps: [
    'recorder.ts',
    '    if (s.open.size > 1) s.overlaps.push([...s.open.keys()]);\n',
    '',
  ],
};

async function tool(): Promise<{
  plugin: typeof shipped;
  recording: typeof shippedRecording;
  where: string;
}> {
  if (RULE === undefined)
    return {
      plugin: shipped,
      recording: shippedRecording,
      where: 'the worktree',
    };
  const edit = EDITS_OF[RULE];
  if (!edit) throw new Error(`no edit for rule ${RULE}`);
  const copy = join(freshDir(`tool-${RULE}`), 'lib');
  cpSync(join(WORKTREE, 'packages/alibi/src/lib'), copy, { recursive: true });
  const path = join(copy, edit[0]);
  const text = readText(path);
  if (!text.includes(edit[1]))
    throw new Error(
      `${edit[0]} no longer holds the text the edit of ${RULE} replaces`,
    );
  writeText(path, text.replace(edit[1], edit[2]));
  return {
    plugin: (await import(join(copy, 'plugin.ts'))) as typeof shipped,
    recording: (await import(
      join(copy, 'recording.ts')
    )) as typeof shippedRecording,
    where: copy,
  };
}

/** An assignment to an imported name that its module does not export. */
const PIN_A: Program = {
  ...program([
    mod('m', [decl('x', num(1), { exported: true })]),
    mod('a.spec', [
      imp('m', 'q'),
      test('writes q', [ex(set(ref('q'), num(1)))]),
      test('reads q', [expectToBe(ref('q'), num(1))]),
    ]),
  ]),
  platform: 'vitest',
};

const dyn = (spec: string): Expr => ({ t: 'dyn', spec: { t: 'str', v: spec } });

/** The model's pinned pair for the load window: a module one test loads with `import()` and the next reads. */
const LAZY: { p: Program; patch: (spec: string) => string } = {
  p: {
    ...program([
      mod('lazy', [
        func('compute', [], [ret(num(1))]),
        decl('value', call(ref('compute')), { exported: true }),
      ]),
      mod('a.spec', [
        test('loads it', [ex(dyn('lazy'))]),
        test('reads it', [ex(get(ref('reg'), 'get'))]),
      ]),
    ]),
    platform: 'vitest',
  },
  patch: (text) =>
    text.replace(
      '(() => { import("lazy"); })',
      '(async () => { await import("lazy"); })',
    ),
};

type Case = { name: string; p: Program; patch?: (spec: string) => string };

function cases(): { inside: Case[]; left: Record<string, number> } {
  const inside: Case[] = [];
  const left: Record<string, number> = {};
  for (let seed = 0; seed < SEEDS; seed++) {
    const o = { fragment: seed % 4 === 3 ? 'any' : 'direct' } as const;
    const p0 = genProgram(seed, o);
    const all = [{ name: `seed ${seed}`, p: p0 }];
    for (let e = 1; e <= EDITS; e++)
      all.push({
        name: `seed ${seed} edit ${e}`,
        p: editProgram(p0, seed * 31 + e, o).p,
      });
    for (const c of all) {
      const p: Program = { ...c.p, platform: 'vitest' };
      const why = inDomain(p) ?? comparableWithVitest(p);
      if (why === undefined) inside.push({ name: c.name, p });
      else left[why] = (left[why] ?? 0) + 1;
    }
  }
  return { inside, left };
}

const STATES: Record<string, string> = {
  pass: 'passed',
  skip: 'skipped',
  fail: 'failed',
};

type Tally = {
  pins: unknown[];
  elided: string[];
  plainDiffers: string[];
  unwritten: number;
  compared: number;
  resultsDiffer: string[];
  less: string[];
  more: Map<string, number>;
  examples: Map<string, string[]>;
  firstLess?: string;
};

async function sweep(
  list: Case[],
  t: Awaited<ReturnType<typeof tool>>,
  tally: Tally,
) {
  for (const lenient of [false, true]) {
    const mine = list.filter(
      (c) => c.p.config.includes('passWithNoTests') === lenient,
    );
    if (mine.length === 0) continue;
    const root = projectDir('parity');
    const programs = new Map<string, Program>();
    mine.forEach((c, n) => {
      const folder = `p${n}`;
      programs.set(folder, c.p);
      writePrinted(c.p, join(root, folder));
      if (c.patch)
        for (const spec of c.p.specs) {
          const path = join(root, folder, `${spec}.ts`);
          const was = readText(path);
          const now = c.patch(was);
          if (now === was && spec === c.p.specs[0])
            throw new Error(
              `the patch of ${c.name} found nothing to change in\n${was}`,
            );
          writeText(path, now);
        }
    });
    const resolve: Resolver = (from, specifier, r) => {
      const folder = from.split('/')[0]!;
      const p = programs.get(folder);
      const target = p && toyTarget(p, folder, specifier);
      if (!target) return relativeOnly(from, specifier, r);
      return 'file' in target
        ? { k: 'file', path: target.file }
        : { k: 'package', name: target.pkg, key: target.key, inlined: false };
    };
    const plugin = t.plugin.alibi({ resolve });
    const run = await runOnce({
      root,
      cacheDir: join(SCRATCH, 'cache', 'parity'),
      include: ['**/*.spec.ts'],
      exclude: ['**/node_modules/**'],
      plugins: [toyResolver(root, programs), plugin],
      passWithNoTests: lenient,
      limitMs: ALL ? 1_800_000 : 300_000,
    });
    const plain = await runOnce({
      root,
      cacheDir: join(SCRATCH, 'cache', 'parity-plain'),
      include: ['**/*.spec.ts'],
      exclude: ['**/node_modules/**'],
      plugins: [toyResolver(root, programs)],
      passWithNoTests: lenient,
      limitMs: ALL ? 1_800_000 : 300_000,
    });
    for (const line of differ(plain.outcome, run.outcome))
      tally.plainDiffers.push(line);
    const tree = plugin.tree()!;
    const arrived = new Map(plugin.arrivals.map((a) => [a.key, a]));
    mine.forEach((c, n) => {
      const folder = `p${n}`;
      const model = modelRecordings(c.p, RULES);
      const written = new Set<string>();
      for (const n of model.norms.values()) {
        for (const x of n.tests)
          for (const [k, b] of Object.entries(x.access))
            if (b[1]) written.add(k);
        for (const h of Object.values(n.hooks))
          for (const [k, b] of Object.entries(h)) if (b[1]) written.add(k);
      }

      const m = new ModelTree(c.p, RULES);
      const ids = new Ids(m, tree, c.p.specs, `${folder}/`);
      for (const spec of c.p.specs) {
        const key = `${folder}/${spec}.ts`;
        const report = model.report.get(spec)!;
        const want = [...report.tests.values()].map((r) => STATES[r.s]);
        const have = [...run.outcome.tests]
          .filter(([k]) => k.startsWith(`${key} > `))
          .map(([, v]) => v.split(' ')[0]);
        const fileError = run.outcome.modules.get(key) !== '[]';
        if (
          report.fileError !== undefined ||
          fileError ||
          JSON.stringify(want) !== JSON.stringify(have)
        ) {
          if (c.name.startsWith('pin '))
            tally.pins.push({
              name: c.name,
              spec,
              resultsDiffer: {
                model: want,
                real: have,
                fileError: run.outcome.modules.get(key),
              },
            });
          else
            tally.resultsDiffer.push(
              `${c.name} ${spec}: model ${report.fileError ?? ''} ${JSON.stringify(want)} real ${run.outcome.modules.get(key)} ${JSON.stringify([...run.outcome.tests].filter(([k]) => k.startsWith(`${key} > `)).map(([k, v]) => `${k.slice(key.length + 3)} ${v}`))}`.slice(
                0,
                1500,
              ),
            );
          if (!c.name.startsWith('pin ')) continue;
        }
        const a = arrived.get(key);
        const norm = model.norms.get(spec);
        if (!a?.recording || !norm) {
          tally.less.push(`${c.name} ${spec}: no recording arrived`);
          continue;
        }
        const r = t.recording.recording(
          tree,
          key,
          a.recording,
          a.windows,
          a.text,
        );
        const real = realNorm(
          r,
          ids,
          suitePairs(
            norm.tests,
            r.order.map((id) => r.tests[id]!),
          ),
        );
        if (process.env['ALIBI_RECORD_DUMP'] === c.name)
          appendFileSync(
            join(SCRATCH, 'dump.txt'),
            `${c.name} ${spec} in ${root}/${folder}\nMODEL ${JSON.stringify(norm)}\nREAL ${JSON.stringify(real)}\nRAW ${JSON.stringify(a.recording)} ${JSON.stringify([...a.windows])}\n\n`,
          );
        if (SPOIL === 'unit')
          real.tests.find((x) => x.fns.length > 0)?.fns.shift();
        tally.compared++;
        const found: Gap[] = [
          ...ids.problems.map((x): Gap => ({
            kind: 'less',
            what: 'pairing',
            where: x,
            id: '',
          })),
          ...gaps(norm, real),
        ];
        if (c.name.startsWith('pin '))
          tally.pins.push({
            name: c.name,
            spec,
            model: norm.tests.map((x) => [x.name, x.access]),
            modelHooks: norm.hooks,
            real: real.tests.map((x) => [x.name, x.access]),
            realHooks: real.hooks,
            gaps: found.map((g) => `${g.kind} ${g.where}: ${g.what} ${g.id}`),
          });
        for (const g of found) {
          const line = `${c.name} ${spec} ${g.where}: ${g.what} ${g.id} (model ${JSON.stringify(norm.tests.find((_x, n) => g.where.startsWith(`test ${n} `))?.access[g.id] ?? null)}, real ${JSON.stringify(real.tests.find((_x, n) => g.where.startsWith(`test ${n} `))?.access[g.id] ?? null)})`;
          const moduleOf = (id: string) =>
            id.replace(/^fn:/, '').split('#')[0]!;
          const realModules = new Set(
            [...real.file.fns, ...real.tests.flatMap((x) => x.fns)].map(
              moduleOf,
            ),
          );
          if (
            g.kind === 'less' &&
            g.what === 'fn' &&
            !realModules.has(moduleOf(g.id))
          ) {
            tally.elided.push(`${c.name} ${spec} ${g.where}: ${g.id}`);
            continue;
          }
          if (g.kind === 'less' && g.what === 'access' && !written.has(g.id)) {
            tally.unwritten++;
            continue;
          }
          if (g.kind === 'less') {
            tally.less.push(line);
            tally.firstLess ??= c.name;
          } else {
            const name = g.id.endsWith('#*')
              ? `${g.what} (module object)`
              : g.what;
            tally.more.set(name, (tally.more.get(name) ?? 0) + 1);
            const list = tally.examples.get(name) ?? [];
            if (list.length < 12) list.push(line);
            tally.examples.set(name, list);
          }
        }
      }
    });
  }
}

describe('the recording equals the model recorder', () => {
  it(`on printed programs (${SEEDS} seeds, ${EDITS} edits each) and the model's pinned load-window pair`, async () => {
    const t = await tool();
    const { inside, left } = cases();
    const tally: Tally = {
      pins: [],
      elided: [],
      plainDiffers: [],
      unwritten: 0,
      compared: 0,
      resultsDiffer: [],
      less: [],
      more: new Map(),
      examples: new Map(),
    };
    await sweep(
      [
        ...inside,
        { name: 'pinned: a module loaded by one test', ...LAZY },
        {
          name: 'pin a: an assignment to an import m does not export',
          p: PIN_A,
        },
      ],
      t,
      tally,
    );
    appendFileSync(
      LOG,
      `${JSON.stringify({
        at: new Date().toISOString(),
        rule: RULE ?? null,
        spoil: SPOIL ?? null,
        tool: t.where,
        programs: inside.length,
        left,
        compared: tally.compared,
        plainDiffers: tally.plainDiffers.length,
        plainDiffersSome: tally.plainDiffers.slice(0, 10),
        modelAccessToUnwritten: tally.unwritten,
        moduleNeverRan: tally.elided.length,
        moduleNeverRanSome: tally.elided.slice(0, 6),
        resultsDiffer: tally.resultsDiffer.length,
        resultsDifferSome: tally.resultsDiffer.slice(0, 60),
        less: tally.less.length,
        firstLess: tally.firstLess ?? null,
        lessSome: tally.less.slice(0, 20),
        lessKinds: Object.fromEntries(
          [
            ...tally.less.reduce((m, l) => {
              const k = l
                .replace(/^.*?(test \d+ "[^"]*"[^:]*|file|hook [^:]*): /, '')
                .replace(/ \(model.*$/, '')
                .replace(/:(?!.*#\*).*$/, '')
                .replace(/#(?!\*).*$/, '')
                .replace(/ \d+,\d+$/, '');
              m.set(k, [...(m.get(k) ?? []), l]);
              return m;
            }, new Map<string, string[]>()),
          ].map(([k, v]) => [k, { n: v.length, some: v.slice(0, 4) }]),
        ),
        more: Object.fromEntries(tally.more),
        examples: Object.fromEntries(tally.examples),
        pins: tally.pins,
        orphans: orphans().map((l) => l.trim().split(/\s+/)[0]),
      })}\n`,
    );
    expect(tally.compared).toBeGreaterThan(0);
    expect(
      tally.plainDiffers.slice(0, 10),
      `${tally.plainDiffers.length} results differ between the plain and the marked run`,
    ).toEqual([]);
    expect(
      tally.less.slice(0, 10),
      `${tally.less.length} places where the real recording holds less`,
    ).toEqual([]);
  });
});

/**
 * A write through a re-exported namespace, in real syntax: the toy has no
 * `export * as`. Plain vitest is the truth that the two tests share state.
 */
describe('pin b: a write through a re-exported namespace, read through another import', () => {
  it('shares state under plain vitest, and the recording ties writer and reader', async () => {
    const root = projectDir('pin-b');
    writeText(join(root, 'm2.ts'), 'export const y = 0;\n');
    writeText(join(root, 'barrel.ts'), "export * as space from './m2';\n");
    writeText(
      join(root, 'a.spec.ts'),
      [
        "import * as b from './barrel';",
        "import * as m from './m2';",
        "test('writes', () => { (b.space as Record<string, unknown>).z = 1; });",
        "test('reads', () => { expect((m as Record<string, unknown>).z).toBe(1); });",
      ].join('\n'),
    );
    const base = { root, include: ['a.spec.ts'], limitMs: 120_000 };
    const both = await runOnce({
      ...base,
      plugins: [],
      cacheDir: join(SCRATCH, 'cache', 'pin-b'),
    });
    const alone = await runOnce({
      ...base,
      plugins: [],
      cacheDir: join(SCRATCH, 'cache', 'pin-b'),
      testNamePattern: '^reads$',
    });
    const plugin = shipped.alibi();
    const marked = await runOnce({
      ...base,
      plugins: [plugin],
      cacheDir: join(SCRATCH, 'cache', 'pin-b-m'),
    });
    const a = plugin.arrivals[0]!;
    const r = shippedRecording.recording(
      plugin.tree()!,
      a.key,
      a.recording!,
      a.windows,
      a.text,
    );
    const access = Object.fromEntries(
      r.order.map((id) => [id, r.tests[id]!.access]),
    );
    const shared = Object.keys(access['reads'] ?? {}).filter(
      (k) => access['reads']![k]!.exposed && access['writes']?.[k]?.wrote,
    );
    appendFileSync(
      LOG,
      `${JSON.stringify({ at: new Date().toISOString(), pin: 'b', both: [...both.outcome.tests], alone: [...alone.outcome.tests], marked: [...marked.outcome.tests], access, shared })}\n`,
    );
    expect(
      [...both.outcome.tests.values()].map((v) => v.split(' ')[0]),
    ).toEqual(['passed', 'passed']);
    expect(alone.outcome.tests.get('a.spec.ts > reads')?.split(' ')[0]).toBe(
      'failed',
    );
    expect(
      shared,
      `the recording ties no binding: ${JSON.stringify(access)}`,
    ).not.toEqual([]);
  });
});
