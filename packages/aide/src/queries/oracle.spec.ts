// The oracle: after any sequence of edits, the incrementally refreshed facts equal a fresh full
// extraction, as sets. Generated projects (oracle-model.ts) in a temporary folder; the query cache is
// written inside the project root on purpose, as tools do. More runs: AIDE_ORACLE_RUNS=500
// AIDE_ORACLE_STEPS=12 vitest run src/queries/oracle.spec.ts (AIDE_ORACLE_SEED to replay).
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import type { ProjectConfig } from './config.ts';
import { extractProject } from './extract.ts';
import type { Facts } from './facts.ts';
import {
  apply,
  model,
  op,
  removeAll,
  textOf,
  touched,
  TSCONFIG,
  writeModel,
  writePackage,
  type Model,
} from './oracle-model.ts';
import { escapeModel, escapeOp } from './oracle-escapes.ts';
import { makeStore } from './store.ts';

const RUNS = Number(process.env['AIDE_ORACLE_RUNS'] ?? 10);
const STEPS = Number(process.env['AIDE_ORACLE_STEPS'] ?? 8);
const SEED = process.env['AIDE_ORACLE_SEED'];
/** Report the first failure as found, without shrinking it (each try costs two extractions). */
const NO_SHRINK = process.env['AIDE_ORACLE_NOSHRINK'] === '1';
const VENDOR = join(import.meta.dirname, 'fixtures', 'alpha', 'vendor');

const comparable = (f: Facts) => ({
  sources: f.sources,
  decls: f.decls,
  uses: f.uses,
  packageUses: f.packageUses,
  loads: f.loads,
  tokens: f.tokens,
  identifiers: f.meta.identifiers,
});

/** Lets the clock move past the last write, so no write lands in the same instant as a refresh. */
const pause = () => {
  const until = Date.now() + 3;
  while (Date.now() < until) {
    // busy wait: tests are synchronous
  }
};

const listing = (m: Model) =>
  [...m]
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([file, stmts]) => `--- src/${file}.ts\n${textOf(file, stmts)}`)
    .join('\n');

export const stats = {
  runs: 0,
  steps: 0,
  unchanged: 0,
  incremental: 0,
  full: 0,
  reread: 0,
  sources: 0,
  /** How often the new facts showed up in a compared extraction. */
  units: 0,
  docs: 0,
  packageUses: 0,
  /** Dynamic-import loads, and those that are also static. */
  loads: 0,
  alsoStatic: 0,
};

/** Runs one generated project through its edits, comparing after each; throws on a difference. */
export const runOracle = (
  initial: Model,
  ops: readonly Parameters<typeof apply>[1][],
) => {
  const root = mkdtempSync(join(tmpdir(), 'aide-oracle-'));
  try {
    cpSync(VENDOR, join(root, 'vendor'), { recursive: true });
    writePackage(root);
    writeFileSync(join(root, 'tsconfig.json'), TSCONFIG);
    mkdirSync(join(root, 'src'), { recursive: true });
    writeModel(root, undefined, initial);
    pause();
    const config: ProjectConfig = {
      name: 'oracle',
      root,
      tsconfigs: [join(root, 'tsconfig.json')],
      exclude: ['vendor/**'],
    };
    const store = makeStore({ cacheDir: join(root, '.cache', 'queries') });
    store.get(config);
    stats.runs++;
    let m = initial;
    for (const [step, o] of ops.entries()) {
      const next = apply(m, o);
      writeModel(root, m, next, touched(m, o));
      pause();
      const got = store.get(config);
      const want = extractProject(config);
      stats.steps++;
      if (!got.refreshed) stats.unchanged++;
      else if (got.mode === 'incremental') {
        stats.incremental++;
        stats.reread += got.files ?? 0;
        stats.sources += got.facts.sources.length;
      } else stats.full++;
      const a = comparable(got.facts);
      const b = comparable(want);
      stats.units += want.decls.filter(
        (d) => d.name === 'default' || d.name === '(top-level)',
      ).length;
      stats.docs += want.decls.filter((d) => d.doc !== undefined).length;
      stats.packageUses += want.packageUses.length;
      stats.loads += want.loads.length;
      stats.alsoStatic += want.loads.filter((l) => l[3]).length;
      if (JSON.stringify(a) !== JSON.stringify(b)) {
        const diff = (k: keyof typeof a) => {
          const x = (a[k] as unknown[]).map((v) => JSON.stringify(v));
          const y = (b[k] as unknown[]).map((v) => JSON.stringify(v));
          return `${k}: only incremental ${JSON.stringify(x.filter((v) => !y.includes(v)))}; only full ${JSON.stringify(y.filter((v) => !x.includes(v)))}`;
        };
        const kinds = (
          [
            'sources',
            'decls',
            'uses',
            'packageUses',
            'loads',
            'tokens',
          ] as const
        )
          .map(diff)
          .join('\n');
        throw new Error(
          `step ${step} (${JSON.stringify(o)}; ${got.mode} ${got.files} files, ${got.reason}):\n${kinds}\n` +
            `identifiers ${a.identifiers} vs ${b.identifiers}\nbefore:\n${listing(m)}\nafter:\n${listing(next)}`,
        );
      }
      m = next;
    }
  } finally {
    removeAll(root);
  }
};

describe('incremental refresh equals a full extraction', () => {
  afterAll(() => {
    process.stderr.write(`oracle: ${JSON.stringify(stats)}\n`);
  });

  it('over generated projects and edit sequences', { timeout: 600_000 }, () => {
    fc.assert(
      fc.property(
        model,
        fc.array(op, { minLength: 1, maxLength: STEPS }),
        (initial, ops) => {
          runOracle(initial, ops);
        },
      ),
      {
        numRuns: RUNS,
        endOnFailure: NO_SHRINK,
        ...(SEED ? { seed: Number(SEED) } : {}),
      },
    );
    expect(stats.steps).toBeGreaterThan(0);
  });

  it(
    'over projects built around an escaping module namespace',
    { timeout: 600_000 },
    () => {
      fc.assert(
        fc.property(
          escapeModel,
          fc.array(escapeOp, { minLength: 1, maxLength: STEPS }),
          (initial, ops) => {
            runOracle(initial, ops);
          },
        ),
        {
          numRuns: RUNS,
          endOnFailure: NO_SHRINK,
          ...(SEED ? { seed: Number(SEED) } : {}),
        },
      );
    },
  );
});
