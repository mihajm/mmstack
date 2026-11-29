import { writeFileSync } from 'node:fs';
import {
  BECAME_WATCHED,
  COMPLETED_IN_FULL,
  FILE_MARK,
  KEPT,
  OFF,
  PACKAGE_PLACE,
  UNEXPORTED,
  history,
  type Kept,
  type Call,
  type Finding,
  type Spoiler,
} from './decision.parity.support';
import type * as Truth from './model/truth';
import { editProgram, genProgram, type GenOptions } from './model/gen';
import type { Platform, Program } from './model/lang';
import { RULES, type Rules } from './model/units';
import { inDomain } from './tree.parity.print';

const calls = vi.hoisted(() => [] as Call[]);

vi.mock('./model/truth', async (importOriginal) => {
  const actual = await importOriginal<typeof Truth>();
  const runSpec: typeof actual.runSpec = (p, spec, given, ...rest) => {
    const probe: Truth.Probe = (given as Truth.Probe | undefined) ?? {};
    let collected: Truth.Collected[] | undefined;
    const seen =
      'anchors' in probe
        ? probe
        : {
            ...probe,
            collected: (tests: Truth.Collected[], bare: number) => {
              collected = tests;
              probe.collected?.(tests, bare);
            },
          };
    const out = actual.runSpec(p, spec, seen, ...rest);
    calls.push({
      spec,
      probe,
      selected: rest[0] !== undefined,
      out,
      time: rest[2]?.time ?? 0,
      ...(collected === undefined ? {} : { collected }),
    });
    return out;
  };
  return { ...actual, runSpec };
});

const SEEDS = Number(process.env['ALIBI_SEEDS'] ?? 300);
const EDITS = 5;
const PLATFORMS: Platform[] = ['vitest', 'bundled'];
const SPOIL = process.env['ALIBI_DECISION_SPOIL'] as Spoiler;
const KEYS = process.env['ALIBI_DECISION_KEYS'];
const ONLY = process.env['ALIBI_DECISION_ONLY'];
const MARKER = process.env['ALIBI_DECISION_NO_MARKER'] === undefined;
/** `none` leaves out, as before the facts were kept, every history whose key or recorded fs fact changes. */
const KEPT_NOW: ReadonlySet<Kept> =
  process.env['ALIBI_DECISION_KEPT'] === 'none' ? new Set() : KEPT;
for (const name of (process.env['ALIBI_DECISION_OFF'] ?? '').split(','))
  if (name !== '') OFF.add(name);

const R: Rules = RULES;

vi.setConfig({ testTimeout: Math.max(120_000, SEEDS * 3_000) });

type Tally = {
  programs: number;
  histories: number;
  steps: number;
  compared: number;
  complete: number;
  out: Map<string, number>;
  unkept: Map<string, number>;
  exercised: Map<string, number>;
  kinds: Map<string, number>;
  findings: (Finding & { seed: number; platform: Platform })[];
  untranslated: string[];
  tied: { same: number; differ: string[] };
  marker: { added: number; ranLoose: number };
  /** Histories that met a changed key or a changed recorded fs fact, by the first of them. */
  entered: Map<string, number>;
};

const bump = (m: Map<string, number>, k: string, n = 1) =>
  m.set(k, (m.get(k) ?? 0) + n);

function edits(p0: Program, seed: number, o: GenOptions, platform: Platform) {
  const out: Program[] = [{ ...p0, platform }];
  for (let e = 0; e < EDITS; e++) {
    const { p } = editProgram(out[e]!, seed * 131 + e, o);
    out.push({ ...p, platform });
  }
  return out;
}

function sweep(fragment: GenOptions['fragment']): Tally {
  const o: GenOptions = { fragment };
  const t: Tally = {
    programs: 0,
    histories: 0,
    steps: 0,
    compared: 0,
    complete: 0,
    out: new Map(),
    unkept: new Map(),
    exercised: new Map(),
    kinds: new Map(),
    findings: [],
    untranslated: [],
    tied: { same: 0, differ: [] },
    marker: { added: 0, ranLoose: 0 },
    entered: new Map(),
  };
  for (let seed = 0; seed < SEEDS; seed++) {
    if (ONLY !== undefined && Number(ONLY) !== seed) continue;
    const p0 = genProgram(seed, o);
    t.programs++;
    for (const platform of PLATFORMS) {
      t.histories++;
      const h = history(
        edits(p0, seed, o, platform),
        R,
        calls,
        inDomain,
        SPOIL,
        ONLY === undefined
          ? undefined
          : (what, x) =>
              console.log(`${platform} ${what}: ${JSON.stringify(x)}`),
        MARKER,
        KEPT_NOW,
      );
      if (h.entered.length > 0) bump(t.entered, h.entered[0]!);
      t.tied.same += h.tied.same;
      t.marker.added += h.marker.added;
      t.marker.ranLoose += h.marker.ranLoose;
      t.tied.differ.push(
        ...h.tied.differ.map((x) => `${seed} ${platform} ${x}`),
      );
      t.steps += h.steps;
      t.compared += h.compared;
      if (h.out === undefined) t.complete++;
      else bump(t.out, h.out);
      for (const [k, n] of h.unkept) bump(t.unkept, k, n);
      for (const [k, n] of h.exercised) bump(t.exercised, k, n);
      t.untranslated.push(...h.untranslated.slice(0, 2));
      for (const f of h.findings) {
        bump(
          t.kinds,
          `${f.kind === 'allowed' && f.what.startsWith(`${BECAME_WATCHED}:`) ? `allowed, ${BECAME_WATCHED}` : f.kind === 'allowed' && f.what.startsWith(`${UNEXPORTED}:`) ? `allowed, ${UNEXPORTED}` : f.kind === 'allowed' && f.what.startsWith(`${PACKAGE_PLACE}:`) ? `allowed, ${PACKAGE_PLACE}` : f.kind === 'allowed' && f.what.startsWith(`${FILE_MARK}:`) ? `allowed, ${FILE_MARK}` : f.kind === 'allowed' && f.what.startsWith(`${COMPLETED_IN_FULL}:`) ? `allowed, ${COMPLETED_IN_FULL}` : f.kind} (${f.where})`,
        );
        t.findings.push({ ...f, seed, platform });
      }
    }
  }
  return t;
}

const show = (f: Tally['findings'][number], fragment: string) =>
  `seed ${f.seed} (${fragment}, ${f.platform}), step ${f.step}, ${f.spec}, ${f.where}: ${f.kind}: ${f.what}\n  model ${f.model}\n  real  ${f.real}`;

const report = (t: Tally) =>
  JSON.stringify({
    programs: t.programs,
    histories: t.histories,
    complete: t.complete,
    steps: t.steps,
    decisions: t.compared,
    out: Object.fromEntries(t.out),
    unkept: Object.fromEntries(t.unkept),
    exercised: Object.fromEntries(t.exercised),
    findings: Object.fromEntries(t.kinds),
    untranslated: t.untranslated.slice(0, 4),
    marker: t.marker,
    entered: Object.fromEntries(t.entered),
    tiedSkippedNeverRan: {
      same: t.tied.same,
      differ: t.tied.differ.slice(0, 4),
    },
  });

const keys: { key: string; text: string }[] = [];

afterAll(() => {
  if (KEYS) writeFileSync(KEYS, JSON.stringify(keys, null, 1));
});

describe.each(['direct', 'any'] as const)(
  'the real record and decision against the model (%s programs)',
  (fragment) => {
    it(`agree over ${SEEDS} programs, both platforms, ${EDITS} edits each with the record carried`, () => {
      const t = sweep(fragment);
      console.log(`decision parity ${fragment} ${SPOIL ?? ''} ${report(t)}`);
      for (const f of t.findings)
        keys.push({
          key: `${fragment} ${f.platform} ${f.seed} ${f.step} ${f.spec} ${f.where} ${f.kind}`,
          text: show(f, fragment),
        });
      const failing = t.findings
        .filter(
          (f) => !['reason', 'allowed', 'loose never ran'].includes(f.kind),
        )
        .sort(
          (a, b) =>
            (a.kind === 'unsound' ? 0 : 1) - (b.kind === 'unsound' ? 0 : 1),
        );
      const bySort = new Map<string, typeof failing>();
      for (const f of failing) {
        const sort = `${f.kind} ${f.where}: ${f.what.replace(/\[.*$|:.*$/, '')}`;
        bySort.set(sort, [...(bySort.get(sort) ?? []), f]);
      }
      if (failing.length)
        throw new Error(
          `${failing.length} differences, the first at seed ${failing[0]!.seed}\n\n${[
            ...bySort,
          ]
            .map(
              ([sort, fs]) =>
                `${fs.length} x ${sort}; seeds ${[...new Set(fs.map((f) => f.seed))].slice(0, 8).join(' ')}\n${show(fs[0]!, fragment)}`,
            )
            .join('\n\n')}`,
        );
      if (ONLY === undefined) expect(t.steps).toBeGreaterThan(SEEDS);
    });
  },
);
