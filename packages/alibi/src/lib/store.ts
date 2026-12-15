import { createHash, randomBytes } from 'node:crypto';
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type { Folder } from './addon';
import type { SpecDecision } from './decision';
import type { EnvKey, StatCache, Stamp } from './envkey';
import type { SpecRecord } from './record';
import type { Kept, KeptAnswer } from './resolve';
import type { FileSummary } from './summary';

export const FORMAT = 11;

const RECORDS = 'records';
const SUMMARIES = 'summaries';
const WATCHED = 'watched';
const RESOLUTIONS = 'resolutions';
const ENVS = 'envs';
const UNMARKED = 'unmarked';
const STATS = 'stats.json';
const OFF = 'off';
const TREE = 'tree.json';
const STEPS = 'steps';
const ADDONS = 'addons';
const FORMAT_FILE = 'format';
const RUNS = 'runs';
const RUN = 'run';
const DAY = 24 * 60 * 60 * 1000;

/** What the store keeps of one spec file of one project. */
export type Entry = {
  record: SpecRecord;
  /** The file's task tree as the main process held it when the file ended, as plain data. */
  tree: unknown;
  /** The runner's id of each recorded test's task in `tree`, by the cache's name of the test. */
  tasks: Record<string, string>;
  /** The environment key the record was made under. */
  env?: string;
  /** The tree keeps what each test printed (`testOutput` was on). */
  output?: boolean;
};

/** A project's environment key now, and the one before it, each with its parts. */
export type Envs = { current: EnvKey; previous?: EnvKey };

/** `ALIBI_FRESH` is set: this run runs every test and keeps what they give, as after `alibi clear`, store kept. */
export const fresh = (env: NodeJS.ProcessEnv = process.env) => {
  const v = env['ALIBI_FRESH'];
  return v !== undefined && v !== '' && v !== '0' && v !== 'false';
};

/** Where a workspace keeps its store, from the root it was found at. */
export const storeDir = (root: string) =>
  join(root, 'node_modules', '.cache', 'alibi');

const sha = (text: string) =>
  createHash('sha256').update(text, 'utf8').digest('hex');

/** Keys sorted at every level, so one value always gives the same bytes. */
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (value === null || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort())
    out[key] = sorted((value as Record<string, unknown>)[key]);
  return out;
}

export const serialize = (value: unknown) =>
  `${JSON.stringify(sorted(value))}\n`;

function read(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

const isObject = (x: unknown): x is Record<string, unknown> =>
  x !== null && typeof x === 'object' && !Array.isArray(x);

const isStrings = (x: unknown): x is string[] =>
  Array.isArray(x) && x.every((s) => typeof s === 'string');

const isKey = (x: unknown): x is EnvKey =>
  isObject(x) &&
  typeof x['key'] === 'string' &&
  Array.isArray(x['parts']) &&
  x['parts'].every(
    (p) =>
      Array.isArray(p) &&
      p.length === 2 &&
      typeof p[0] === 'string' &&
      typeof p[1] === 'string',
  );

const isStamp = (x: unknown): x is Stamp =>
  isObject(x) &&
  ['size', 'mtime', 'ctime', 'ino', 'hash'].every(
    (k) => typeof x[k] === 'string',
  ) &&
  (x['links'] === undefined || x['links'] === null || isStrings(x['links']));

/** Records, per-file summaries and the last decided tree of one workspace, on disk. */
export class Store {
  readonly dir: string;
  /** The project this store's workspace-wide files belong to, when processes of several projects write one store. */
  readonly scope: string | undefined;

  constructor(dir: string, scope?: string) {
    this.dir = dir;
    this.scope = scope;
  }

  /** A workspace-wide file or folder of the store, of this store's project when it has one. */
  private own(name: string): string {
    if (this.scope === undefined) return join(this.dir, name);
    const dot = name.lastIndexOf('.');
    const tag = sha(this.scope);
    return dot < 0
      ? join(this.dir, `${name}-${tag}`)
      : join(this.dir, `${name.slice(0, dot)}-${tag}${name.slice(dot)}`);
  }

  private summaries(): string {
    return this.scope === undefined
      ? join(this.dir, SUMMARIES)
      : join(this.dir, SUMMARIES, sha(this.scope));
  }

  private watchedDir(): string {
    return this.scope === undefined
      ? join(this.dir, WATCHED)
      : join(this.dir, WATCHED, sha(this.scope));
  }

  entryPath(project: string, spec: string): string {
    return join(this.dir, RECORDS, `${sha(`${project}\n${spec}`)}.json`);
  }

  entry(project: string, spec: string): Entry | undefined {
    const got = this.current()
      ? read(this.entryPath(project, spec))
      : undefined;
    if (
      !isObject(got) ||
      got['format'] !== FORMAT ||
      got['project'] !== project ||
      got['spec'] !== spec ||
      !isObject(got['record']) ||
      !isObject(got['tasks']) ||
      !('tree' in got)
    )
      return undefined;
    return {
      record: got['record'] as SpecRecord,
      tree: got['tree'],
      tasks: got['tasks'] as Record<string, string>,
      ...(typeof got['env'] === 'string' ? { env: got['env'] } : {}),
      ...(got['output'] === true ? { output: true } : {}),
    };
  }

  /** The record, the task tree and the task ids of one spec file, in one file written with one rename. */
  writeEntry(project: string, spec: string, entry: Entry): void {
    this.ready();
    this.write(this.entryPath(project, spec), {
      format: FORMAT,
      project,
      spec,
      record: entry.record,
      tree: entry.tree,
      tasks: entry.tasks,
      ...(entry.env === undefined ? {} : { env: entry.env }),
      ...(entry.output === true ? { output: true } : {}),
    });
  }

  /** Removes the entry of one spec file: the next decision has nothing to reuse for it. */
  removeEntry(project: string, spec: string): void {
    rmSync(this.entryPath(project, spec), { force: true });
  }

  /** How many runs have been counted. */
  runs(): number {
    if (!this.current()) return 0;
    try {
      const n = Number(readFileSync(this.own(RUNS), 'utf8'));
      return Number.isInteger(n) && n >= 0 ? n : 0;
    } catch {
      return 0;
    }
  }

  /** Counts one more run and returns its number. */
  countRun(): number {
    this.ready();
    const n = this.runs() + 1;
    this.write(this.own(RUNS), n);
    return n;
  }

  /**
   * Makes this invocation's folder of decision files, and removes the folders
   * of invocations that have not touched theirs for a day.
   */
  openRun(now = Date.now()): string {
    this.ready();
    const runs = join(this.dir, RUN);
    mkdirSync(runs, { recursive: true });
    for (const name of readdirSync(runs)) {
      const path = join(runs, name);
      let touched: number;
      try {
        touched = statSync(path).mtimeMs;
      } catch {
        continue;
      }
      if (now - touched > DAY) rmSync(path, { recursive: true, force: true });
    }
    const own = join(runs, `${process.pid}-${randomBytes(6).toString('hex')}`);
    mkdirSync(own);
    return own;
  }

  /** Writes a decision at `path`, which is `decisionPath` of a run folder of this store. */
  writeDecision(path: string, decision: SpecDecision): void {
    this.owned(dirname(path));
    this.write(path, decision);
  }

  closeRun(run: string): void {
    this.owned(run);
    rmSync(run, { recursive: true, force: true });
  }

  private owned(run: string) {
    if (dirname(run) !== join(this.dir, RUN))
      throw new Error(`${run} is no run folder of this store`);
  }

  summary(key: string): FileSummary | undefined {
    const got = this.current()
      ? read(join(this.summaries(), `${key}.json`))
      : undefined;
    return isObject(got) && got['format'] === FORMAT && got['key'] === key
      ? (got['summary'] as FileSummary)
      : undefined;
  }

  /** Writes the summaries the project's files have now and drops every other, and every list of plugin-read files of neither. */
  writeSummaries(
    current: ReadonlyMap<string, FileSummary>,
    lists: ReadonlySet<string> = new Set(),
  ): void {
    this.ready();
    const dir = this.summaries();
    for (const [key, summary] of current)
      if (this.summary(key) === undefined)
        this.write(join(dir, `${key}.json`), { format: FORMAT, key, summary });
    for (const folder of [dir, this.watchedDir()]) {
      let names: string[];
      try {
        names = readdirSync(folder);
      } catch {
        continue;
      }
      for (const name of names) {
        if (!name.endsWith('.json')) continue;
        const key = name.slice(0, -'.json'.length);
        if (!current.has(key) && !(folder !== dir && lists.has(key)))
          rmSync(join(folder, name), { force: true });
      }
    }
  }

  /**
   * The files a plugin read while transforming the module whose summary `key` names, as the last run that
   * transformed it saw them: kept beside the summary, by the same hash.
   */
  watched(key: string): string[] | undefined {
    const got = this.current()
      ? read(join(this.watchedDir(), `${key}.json`))
      : undefined;
    return isObject(got) &&
      got['format'] === FORMAT &&
      got['key'] === key &&
      isStrings(got['files'])
      ? got['files']
      : undefined;
  }

  writeWatched(lists: ReadonlyMap<string, readonly string[]>): void {
    if (lists.size === 0) return;
    this.ready();
    mkdirSync(this.watchedDir(), { recursive: true });
    for (const [key, files] of lists)
      this.write(join(this.watchedDir(), `${key}.json`), {
        format: FORMAT,
        key,
        files: [...files],
      });
  }

  resolutionsPath(project: string): string {
    return join(this.dir, RESOLUTIONS, `${sha(project)}.json`);
  }

  /** The answers of one project's last decision, with what they were made under. */
  resolutions(project: string): Kept | undefined {
    const got = this.current()
      ? read(this.resolutionsPath(project))
      : undefined;
    if (
      !isObject(got) ||
      got['format'] !== FORMAT ||
      got['project'] !== project ||
      typeof got['env'] !== 'string' ||
      !isStrings(got['files']) ||
      !isStrings(got['reached']) ||
      !isObject(got['answers'])
    )
      return undefined;
    return {
      env: got['env'],
      files: got['files'],
      reached: got['reached'],
      answers: got['answers'] as Record<string, KeptAnswer>,
    };
  }

  /** One project's answers, in one file written with one rename; `listing` names the files they were made beside. */
  writeResolutions(project: string, kept: Kept, listing = ''): void {
    this.ready();
    mkdirSync(join(this.dir, RESOLUTIONS), { recursive: true });
    this.write(this.resolutionsPath(project), {
      format: FORMAT,
      project,
      ...kept,
      listing,
    });
  }

  /** The listing the project's kept answers were written with. */
  listing(project: string): string | undefined {
    if (this.resolutions(project) === undefined) return undefined;
    const got = read(this.resolutionsPath(project));
    return isObject(got) && typeof got['listing'] === 'string'
      ? got['listing']
      : undefined;
  }

  envsPath(project: string): string {
    return join(this.dir, ENVS, `${sha(project)}.json`);
  }

  /** The project's environment keys, with the parts each was made of. */
  envs(project: string): Envs | undefined {
    const got = this.current() ? read(this.envsPath(project)) : undefined;
    if (
      !isObject(got) ||
      got['format'] !== FORMAT ||
      got['project'] !== project ||
      !isKey(got['current']) ||
      (got['previous'] !== undefined && !isKey(got['previous']))
    )
      return undefined;
    return {
      current: got['current'],
      ...(got['previous'] === undefined ? {} : { previous: got['previous'] }),
    };
  }

  /** Keeps `key` as the project's current key; the one it replaces becomes the previous. */
  writeEnv(project: string, key: EnvKey): void {
    const had = this.envs(project);
    if (had?.current.key === key.key) return;
    this.ready();
    mkdirSync(join(this.dir, ENVS), { recursive: true });
    this.write(this.envsPath(project), {
      format: FORMAT,
      project,
      current: key,
      ...(had === undefined ? {} : { previous: had.current }),
    });
  }

  unmarkedPath(project: string): string {
    return join(this.dir, UNMARKED, `${sha(project)}.json`);
  }

  /** The module a plugin of the project last served without the tool's marks, under the environment key `env`. */
  unmarked(project: string): { env: string; module: string } | undefined {
    const got = this.current() ? read(this.unmarkedPath(project)) : undefined;
    if (
      !isObject(got) ||
      got['format'] !== FORMAT ||
      got['project'] !== project ||
      typeof got['env'] !== 'string' ||
      typeof got['module'] !== 'string'
    )
      return undefined;
    return { env: got['env'], module: got['module'] };
  }

  /** Keeps that a plugin of the project served `module` without the tool's marks under the environment key `env`. */
  writeUnmarked(project: string, env: string, module: string): void {
    this.ready();
    mkdirSync(join(this.dir, UNMARKED), { recursive: true });
    this.write(this.unmarkedPath(project), {
      format: FORMAT,
      project,
      env,
      module,
    });
  }

  /** What the files of the environment keys looked like when last hashed. */
  stats(): StatCache {
    const got = this.current() ? read(this.own(STATS)) : undefined;
    if (!isObject(got) || got['format'] !== FORMAT || !isObject(got['stamps']))
      return {};
    const out: StatCache = {};
    for (const [path, s] of Object.entries(got['stamps']))
      if (isStamp(s)) out[path] = s;
    return out;
  }

  writeStats(stamps: StatCache): void {
    this.ready();
    this.write(this.own(STATS), { format: FORMAT, stamps });
  }

  /** The last run saw a worker carry modules from one spec file to the next where none should. */
  off(): boolean {
    if (!this.current()) return false;
    try {
      statSync(this.own(OFF));
      return true;
    } catch {
      return false;
    }
  }

  setOff(on: boolean): void {
    if (!on) {
      rmSync(this.own(OFF), { force: true });
      return;
    }
    this.ready();
    this.write(this.own(OFF), 1);
  }

  private trees(): Record<string, unknown> {
    const got = this.current() ? read(this.own(TREE)) : undefined;
    return isObject(got) && got['format'] === FORMAT && isObject(got['roots'])
      ? got['roots']
      : {};
  }

  /** Every unit's hash as of the last decision of the projects at `root`, a path from the workspace root. */
  tree(root = ''): Map<string, string> | undefined {
    const units = this.trees()[root];
    if (!isObject(units)) return undefined;
    return new Map(Object.entries(units as Record<string, string>));
  }

  /** Keeps the units of the projects at `root`; those of other roots stay as they were read just before. */
  writeTree(units: ReadonlyMap<string, string>, root = ''): void {
    this.ready();
    this.write(this.own(TREE), {
      format: FORMAT,
      roots: { ...this.trees(), [root]: Object.fromEntries(units) },
    });
  }

  stepPath(id: string): string {
    return join(this.dir, STEPS, `${sha(id)}.json`);
  }

  /** The key of a step's last success. */
  step(id: string): string | undefined {
    const got = this.current() ? read(this.stepPath(id)) : undefined;
    return isObject(got) &&
      got['format'] === FORMAT &&
      got['id'] === id &&
      typeof got['key'] === 'string'
      ? got['key']
      : undefined;
  }

  writeStep(id: string, key: string): void {
    this.ready();
    mkdirSync(join(this.dir, STEPS), { recursive: true });
    this.write(this.stepPath(id), { format: FORMAT, id, key });
  }

  /** The texts of the add-on `name`, by id, per project when the store has a scope. */
  addon(name: string): Folder {
    const dir =
      this.scope === undefined
        ? join(this.dir, ADDONS, name)
        : join(this.dir, ADDONS, name, sha(this.scope));
    const path = (id: string) => join(dir, `${sha(id)}.json`);
    const text = (got: unknown, id: string) =>
      isObject(got) &&
      got['format'] === FORMAT &&
      got['id'] === id &&
      typeof got['text'] === 'string'
        ? got['text']
        : undefined;
    const scan = () => {
      const texts: [string, string][] = [];
      const unread: string[] = [];
      let names: string[] = [];
      try {
        if (this.current())
          names = readdirSync(dir).filter((n) => n.endsWith('.json'));
      } catch {
        names = [];
      }
      for (const name of names) {
        const got = read(join(dir, name));
        const id = isObject(got) ? got['id'] : undefined;
        const t =
          typeof id === 'string' && `${sha(id)}.json` === name
            ? text(got, id)
            : undefined;
        if (t === undefined) unread.push(name);
        else texts.push([id as string, t]);
      }
      return { texts, unread };
    };
    return {
      read: (id) => (this.current() ? text(read(path(id)), id) : undefined),
      write: (id, value) => {
        this.ready();
        mkdirSync(dir, { recursive: true });
        this.write(path(id), { format: FORMAT, id, text: value });
      },
      all: () => scan().texts.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      remove: (id) => rmSync(path(id), { force: true }),
      sweep: () => {
        for (const name of scan().unread)
          rmSync(join(dir, name), { force: true });
      },
    };
  }

  /** Empties the store. */
  clear(): void {
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch {
      return;
    }
    for (const name of names)
      rmSync(join(this.dir, name), { recursive: true, force: true });
  }

  private format(): number | undefined {
    try {
      const n = Number(readFileSync(join(this.dir, FORMAT_FILE), 'utf8'));
      return Number.isInteger(n) ? n : undefined;
    } catch {
      return undefined;
    }
  }

  private current(): boolean {
    return this.format() === FORMAT;
  }

  /** Drops a store of another format; makes the folders a write needs. */
  private ready() {
    const have = this.format();
    if (have !== FORMAT) {
      if (have !== undefined) this.clear();
      mkdirSync(this.dir, { recursive: true });
      this.write(join(this.dir, FORMAT_FILE), FORMAT);
    }
    mkdirSync(join(this.dir, RECORDS), { recursive: true });
    mkdirSync(this.summaries(), { recursive: true });
  }

  // A reader never sees half a file: the bytes go to a temporary file beside it, then a rename.
  private write(path: string, value: unknown) {
    const temp = `${path}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
    writeFileSync(
      temp,
      typeof value === 'number' ? `${value}\n` : serialize(value),
    );
    renameSync(temp, path);
  }
}
