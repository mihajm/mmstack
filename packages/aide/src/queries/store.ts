// Facts per project, kept in a cache folder and brought up to date when the sources moved on: by
// re-reading only what an edit touched (plan.ts), or by a full extraction when that cannot be shown safe.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { assemble } from './assemble.ts';
import type { ProjectConfig } from './config.ts';
import { openSession, type Session } from './extract.ts';
import {
  FACTS_VERSION,
  type Facts,
  type FileFacts,
  type RefreshMode,
} from './facts.ts';
import {
  fingerprint,
  recheck,
  watchDirs,
  type Difference,
  type Fingerprint,
} from './fingerprint.ts';
import { relativeTo } from './paths.ts';
import { plan } from './plan.ts';

export interface Fresh {
  readonly facts: Facts;
  /** True when this call refreshed the facts. */
  readonly refreshed: boolean;
  /** Why it refreshed: no facts yet, or what changed. */
  readonly reason?: string;
  /** For a refresh: full or incremental, how many files were read, and how long it took. */
  readonly mode?: RefreshMode;
  readonly files?: number;
  readonly ms?: number;
}

interface Entry {
  readonly config: {
    readonly tsconfigs: readonly string[];
    readonly exclude: readonly string[];
  };
  readonly fingerprint: Fingerprint;
  readonly facts: Facts;
  readonly parts: Readonly<Record<string, FileFacts>>;
}

/** Cache file for a project: one per absolute root and project name. */
export const cacheFile = (cacheDir: string, config: ProjectConfig): string => {
  const hash = createHash('sha256')
    .update(`${config.root}\0${config.name}`)
    .digest('hex');
  const safe = config.name.replace(/[^\w.-]+/g, '_');
  return join(cacheDir, `${safe}-${hash.slice(0, 16)}.json`);
};

const readEntry = (file: string): Entry | undefined => {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Entry;
  } catch {
    return undefined;
  }
};

const current = (entry: Entry) =>
  entry.facts?.meta?.version === FACTS_VERSION && !!entry.parts;

const sameConfig = (entry: Entry, config: ProjectConfig) =>
  entry.facts.meta.root === config.root &&
  JSON.stringify(entry.config) ===
    JSON.stringify({ tsconfigs: config.tsconfigs, exclude: config.exclude });

/** Marks sources touched while the extraction ran, so the next call reads them again. */
const settle = (print: Fingerprint, startedMs: number): Fingerprint => {
  const files: Record<string, string> = {};
  for (const [file, stat] of Object.entries(print.files)) {
    const mtime = Number(stat.split(':')[0]);
    files[file] = mtime >= startedMs ? 'changed during extraction' : stat;
  }
  return { ...print, files };
};

export interface StoreOptions {
  readonly cacheDir: string;
  /** Opens a project's programs; tests wrap it to count or fail extractions. */
  readonly open?: (config: ProjectConfig) => Session;
}

export interface GetOptions {
  /** Re-extract every file even when nothing changed. */
  readonly full?: boolean;
}

export const makeStore = ({
  cacheDir,
  open = (c) => openSession(c),
}: StoreOptions) => {
  const memory = new Map<string, Entry>();

  const save = (file: string, entry: Entry) => {
    memory.set(file, entry);
    mkdirSync(cacheDir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(entry));
    renameSync(tmp, file);
  };

  /** Re-extracts, incrementally when `previous` and `diff` allow it, else in full. */
  const refresh = (
    config: ProjectConfig,
    file: string,
    reason: string,
    previous?: { entry: Entry; diff: Difference },
  ): Fresh => {
    const startedMs = Date.now();
    const t0 = performance.now();
    const extractedAt = new Date(startedMs).toISOString();
    const dirs = watchDirs(config.root, config.exclude);
    const session = open(config);
    let parts: ReadonlyMap<string, FileFacts>;
    let mode: RefreshMode = 'full';
    let extracted: number;
    let why = reason;
    try {
      const result = previous
        ? plan({
            old: new Map(Object.entries(previous.entry.parts)),
            own: session.own,
            unitOf: session.unitOf,
            touched: new Set(
              previous.diff.files.map((f) => relativeTo(config.root, f) ?? f),
            ),
            extract: (rels) => session.extract(rels),
          })
        : undefined;
      if (result?.kind === 'incremental') {
        ({ parts, extracted } = result);
        mode = 'incremental';
      } else {
        if (result) why = `${reason}; full extraction: ${result.reason}`;
        parts = session.extract(session.own);
        extracted = parts.size;
      }
      const ms = Math.round(performance.now() - t0);
      const facts = assemble(config, parts, {
        extractedAt,
        ms,
        mode,
        extracted,
        programFiles: session.programFiles,
        diagnostics: session.diagnostics,
      });
      const print = settle(
        fingerprint(config, facts.sources, config.tsconfigs, dirs),
        startedMs,
      );
      save(file, {
        config: { tsconfigs: config.tsconfigs, exclude: config.exclude },
        fingerprint: print,
        facts,
        parts: Object.fromEntries(parts),
      });
      return {
        facts,
        refreshed: true,
        reason: why,
        mode,
        files: extracted,
        ms,
      };
    } finally {
      session.close();
    }
  };

  /** The project's facts, brought up to date first when anything they were read from has changed. */
  const get = (config: ProjectConfig, options: GetOptions = {}): Fresh => {
    const file = cacheFile(cacheDir, config);
    let entry = memory.get(file);
    if (!entry) {
      entry = readEntry(file);
      if (entry) memory.set(file, entry);
    }
    if (options.full) return refresh(config, file, 'full extraction asked for');
    if (!entry) return refresh(config, file, 'no facts yet');
    if (!current(entry))
      return refresh(config, file, 'facts stored in an older format');
    if (!sameConfig(entry, config))
      return refresh(config, file, 'project config changed');
    const diff = recheck(config.root, config.exclude, entry.fingerprint);
    if (!diff) return { facts: entry.facts, refreshed: false };
    if (diff.configs.length) return refresh(config, file, diff.reason);
    if (!diff.files.length && !diff.dirs.length) {
      // Only HEAD moved (a commit, or a switch that changed no own source): the facts stand.
      const t0 = performance.now();
      const print = fingerprint(config, entry.facts.sources, config.tsconfigs);
      save(file, { ...entry, fingerprint: print });
      return {
        facts: entry.facts,
        refreshed: true,
        reason: diff.reason,
        mode: 'incremental',
        files: 0,
        ms: Math.round(performance.now() - t0),
      };
    }
    return refresh(config, file, diff.reason, { entry, diff });
  };

  return { get };
};

export type Store = ReturnType<typeof makeStore>;
