import { AsyncLocalStorage } from 'node:async_hooks';
import type { EventEmitter } from 'node:events';
import { realpathSync } from 'node:fs';
import { basename, dirname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const FORMAT = 1;

/** The key under which the main process provides the workspace root; without it no read is recorded. */
export const ROOT = 'alibi:root';

/**
 * What a read of a path depends on: its bytes, its entries, the paths of its subtree, the bytes of every file
 * in it, whether it is there, what `stat` gives of it, the text it holds as a link, or where it leads.
 */
export type FsKind =
  | 'content'
  | 'listing'
  | 'subtree'
  | 'contents'
  | 'presence'
  | 'stat'
  | 'link'
  | 'real';

export const FS_KINDS: readonly FsKind[] = [
  'content',
  'listing',
  'subtree',
  'contents',
  'presence',
  'stat',
  'link',
  'real',
];

/** A read's key: its kind and its path relative to the real workspace root, with `/`; the root itself is `.`. */
export const fsKey = (kind: FsKind, path: string) => `${kind}:${path}`;

export type AccessEntry = [key: string, exposed: 0 | 1, wrote: 0 | 1];
/**
 * How a test ended that vitest did not see through: `skip`, it skipped itself while it ran and its result is that
 * skip; `none`, it ended without a result of its own (the run was cut short, or a skip came while it was).
 */
export type Ended = 'skip' | 'none';
export type TestWindow = {
  fns: string[];
  /** Each dynamic import: its marker key, then a line break and the specifier when it was written literally. */
  dyn: string[];
  unnamed: 0 | 1;
  access: AccessEntry[];
  timedOut: 0 | 1;
  /** The read keys, present only when the window read something. */
  reads?: string[];
  /** The test's own code read one of the runner's lists of suites and tests; present only then. */
  reflects?: 1;
  /** Present only when the test ended without its window being closed after its last attempt. */
  ended?: Ended;
  /** The calls alibi could not see into while the window was open; present only when there are some. */
  unseen?: string[];
};
/** A collected test; `line` and `column` are 0 when vitest reported no location. */
export type Collected = {
  id: string;
  path: string[];
  line: number;
  column: number;
  run: 0 | 1;
  concurrent: 0 | 1;
  /** Some suite around the test orders its children by a seed, not by the config; present only then. */
  shuffled?: 1;
};
export type CollectedSuite = {
  id: string;
  path: string[];
  line: number;
  column: number;
  bare: 0 | 1;
};
export type HookEntry = [
  suite: string,
  phase: 'before' | 'after',
  access: AccessEntry[],
];
export type FileRecording = {
  format: number;
  collected: Collected[];
  suites: CollectedSuite[];
  file: { fns: string[]; dyn: string[] };
  hooks: HookEntry[];
  overlaps: number[][];
  together: number[][];
  stray: 0 | 1;
  hooksOverlap: 0 | 1;
  opaque: 0 | 1;
  modulesBefore: number;
  /** The file's own read keys, present only when there are some. */
  reads?: string[];
  /** The paths the file's run wrote, renamed or removed, present only when there are some. */
  wrote?: string[];
  /** The root was named and this worker could not see its disk accesses. */
  blind?: 1;
  /** The calls alibi could not see into that went to the file's own window; present only when there are some. */
  unseen?: string[];
  /** Code that is no single test's read one of the runner's lists of suites and tests; present only then. */
  reflects?: 1;
  /**
   * The paths read outside the workspace root, under no `node_modules`, by code that is not vitest's own;
   * sorted, present only when there are some.
   */
  outside?: string[];
};

type Access = { exposed: boolean; wrote: boolean };
type Kind = 'read' | 'write' | 'touch';
type Win = {
  fns: Set<string>;
  dyn: Set<string>;
  unnamed: boolean;
  access: Map<string, Access>;
  reads: Set<string>;
  reflects: boolean;
  unseen: Set<string>;
};

type FileState = {
  file: Win;
  wrote: Set<string>;
  open: Map<string, Win>;
  hooks: Map<string, Map<string, Access>>;
  hook: Map<string, Access> | undefined;
  phases: number;
  hooksOverlap: boolean;
  loading: number;
  began: boolean;
  stray: boolean;
  owns: Map<string, Own>;
  overlaps: string[][];
  modulesBefore: number;
  reflects: boolean;
  outside: Set<string>;
};

/** A test's own code carries its token; `done` once its window closed. */
type Own = { done: boolean; id: string };

type Shared = {
  files: number;
  current: FileState;
  whose?: AsyncLocalStorage<Own>;
  heard?: WeakMap<object, Own>;
};

export type Host = {
  __alibi_state?: Shared;
  __alibi_h?: (key: string) => void;
  __alibi_a?: <T>(key: string, bits: number, value?: T) => T | undefined;
  __alibi_d?: (
    key: string,
    specifier?: string,
  ) => <T>(loading: Promise<T>) => Promise<T>;
};

/** Puts a call of the recorder on the host where no walk of its keys finds it, and only the tool puts it again. */
const put = <K extends keyof Host>(host: Host, name: K, value: Host[K]) =>
  Object.defineProperty(host, name, {
    value,
    enumerable: false,
    writable: false,
    configurable: true,
  });

const win = (): Win => ({
  fns: new Set(),
  dyn: new Set(),
  unnamed: false,
  access: new Map(),
  reads: new Set(),
  reflects: false,
  unseen: new Set(),
});

const fresh = (modulesBefore: number): FileState => ({
  file: win(),
  wrote: new Set(),
  open: new Map(),
  hooks: new Map(),
  hook: undefined,
  phases: 0,
  hooksOverlap: false,
  loading: 0,
  began: false,
  stray: false,
  owns: new Map(),
  overlaps: [],
  modulesBefore,
  reflects: false,
  outside: new Set(),
});

const entries = (access: Map<string, Access>): AccessEntry[] =>
  [...access].map(([key, a]) => [key, a.exposed ? 1 : 0, a.wrote ? 1 : 0]);

/** Where a hit goes: the file while a module loads, else every open test, else the file. */
function at(s: FileState): Win[] {
  if (s.loading > 0) return [s.file];
  return s.open.size > 0 ? [...s.open.values()] : [s.file];
}

function note(s: FileState, key: string, kind: Kind) {
  const into =
    s.open.size > 0
      ? [...s.open.values()].map((w) => w.access)
      : s.hook
        ? [s.hook]
        : [];
  if (into.length === 0 && s.began) s.stray = true;
  for (const map of into) {
    const have = map.get(key);
    if (have) have.wrote ||= kind !== 'read';
    else map.set(key, { exposed: kind !== 'write', wrote: kind !== 'read' });
  }
}

const TOOL = dirname(fileURLToPath(import.meta.url));
const VITEST = /[\\/]node_modules[\\/](?:vitest|@vitest[\\/][^\\/]+)[\\/]/;
const PACKAGE = /[\\/]node_modules[\\/]/;

/** The raw stack frames below `below`, at most `limit` of them, whatever limit the user set; none when unreadable. */
function sites(
  below: (...a: never[]) => unknown,
  limit: number,
): NodeJS.CallSite[] {
  const { prepareStackTrace, stackTraceLimit } = Error;
  const holder: { stack?: unknown } = {};
  let stack: unknown;
  try {
    Error.stackTraceLimit = limit;
    Error.prepareStackTrace = (_e, frames) => frames;
    Error.captureStackTrace(holder, below);
    stack = holder.stack;
  } finally {
    Error.prepareStackTrace = prepareStackTrace;
    Error.stackTraceLimit = stackTraceLimit;
  }
  return Array.isArray(stack) ? (stack as NodeJS.CallSite[]) : [];
}

const fileOf = (f: NodeJS.CallSite): string | undefined => {
  const name = f.getFileName();
  if (name === undefined || name === null) return undefined;
  return name.startsWith('file://') ? fileURLToPath(name) : name;
};

/**
 * The file of the first stack frame outside the tool (and outside node's own modules, with `pastNode`); `undefined`
 * when none. The frames are taken raw, without the source maps a formatted stack goes through.
 */
function firstFrame(
  below: (...a: never[]) => unknown,
  limit: number,
  pastNode: boolean,
): string | undefined {
  for (const f of sites(below, limit)) {
    const file = fileOf(f);
    if (file === undefined || (pastNode && file.startsWith('node:'))) continue;
    if (dirname(file) !== TOOL) return file;
  }
  return undefined;
}

const NEAR = 24;

const pathOf = (name: string) =>
  name.startsWith('file://') ? fileURLToPath(name) : name;

/**
 * A read is vitest's own when its nearest frame outside the tool is vitest's and no frame of the project, that is
 * neither node's, a package's nor the tool's, is anywhere on the stack, async frames included: vitest's matchers
 * read for the test that called them, its runner reads by itself. A stack shorter than `NEAR` is read whole at
 * once; a longer one is taken again, all of it.
 */
function vitests(below: (...a: never[]) => unknown): boolean {
  const near = sites(below, NEAR).map((f) => f.getFileName() ?? undefined);
  const nearest = near.find(
    (n) =>
      n !== undefined &&
      (n.startsWith('node:') || PACKAGE.test(n) || dirname(pathOf(n)) !== TOOL),
  );
  if (nearest === undefined || !VITEST.test(nearest)) return false;
  const all =
    near.length < NEAR
      ? near
      : sites(below, Infinity).map((f) => f.getFileName() ?? undefined);
  for (const n of all) {
    if (n === undefined || n.startsWith('node:') || PACKAGE.test(n)) continue;
    if (dirname(pathOf(n)) !== TOOL) return false;
  }
  return true;
}

/** The worker side of a recording. Its state lives on the host object, `globalThis` in a run. */
export class Recorder {
  private constructor(
    private readonly host: Host & { __alibi_state: Shared },
  ) {}

  /** Puts the three calls the transform inserts on the host; `enabled: false` puts calls that record nothing. */
  static install(host: Host, enabled = true): Recorder {
    if (host.__alibi_state === undefined)
      put(host, '__alibi_state', { files: 0, current: fresh(0) });
    const r = new Recorder(host as Host & { __alibi_state: Shared });
    if (!enabled) {
      put(host, '__alibi_h', () => {});
      put(host, '__alibi_a', (_key, _bits, value) => value);
      put(host, '__alibi_d', () => (loading) => loading);
      return r;
    }
    put(host, '__alibi_h', (key) => r.hit(key));
    put(host, '__alibi_a', (key, bits, value) => {
      r.access(key, bits);
      return value;
    });
    put(host, '__alibi_d', (key, specifier) => r.dyn(key, specifier));
    return r;
  }

  private get s(): FileState {
    return this.host.__alibi_state.current;
  }

  /** A spec file starts: what was recorded for an earlier file of this worker is dropped. */
  startFile() {
    const shared = this.host.__alibi_state;
    shared.current = fresh(shared.files);
    shared.files++;
  }

  hit(key: string) {
    const s = this.s;
    if (s.open.size > 0 && !s.stray) this.late(s);
    for (const w of at(s)) w.fns.add(key);
  }

  /** Code of a test whose window has closed, running while another window is open, makes the file stray. */
  private late(s: FileState) {
    if (this.host.__alibi_state.whose?.getStore()?.done === true)
      s.stray = true;
  }

  /** Runs `fn` as test `id`'s own code: what it schedules carries the test along. */
  runAs<T>(id: string, fn: () => T): T {
    const shared = this.host.__alibi_state;
    const own: Own = { done: false, id };
    shared.current.owns.set(id, own);
    return (shared.whose ??= new AsyncLocalStorage()).run(own, fn);
  }

  /** Test `id` ended, however it ended: a window still open is dropped, and its code is an ended test's. */
  over(id: string) {
    const s = this.s;
    const own = s.owns.get(id);
    if (own !== undefined) own.done = true;
    s.open.delete(id);
  }

  /**
   * One of the runner's lists of suites and tests was read. The test whose own code reads it while its window is
   * open reflects. The file reflects for a read while it loads or collects, while a module loads, in a hook
   * phase, and for a read by code that is no open test's and not vitest's own; vitest's own read is nothing.
   */
  listed() {
    const s = this.s;
    const own = this.host.__alibi_state.whose?.getStore();
    const w = own !== undefined && !own.done ? s.open.get(own.id) : undefined;
    const file = !s.began || s.loading > 0 || (w === undefined && s.phases > 0);
    if (file) s.reflects = true;
    if (w === undefined ? file || s.reflects : w.reflects) return;
    if (vitests(this.listed)) return;
    if (w !== undefined) w.reflects = true;
    else s.reflects = true;
  }

  /**
   * The id of a test or suite was read: it is its index in the file, so the reader learns the runner's list.
   * vitest reads ids all the time, also inside a test's own run, so the reader's frame decides: code that is not
   * vitest's makes the open test whose code it is reflect, else the file.
   */
  identified() {
    const s = this.s;
    const own = this.host.__alibi_state.whose?.getStore();
    const w = own !== undefined && !own.done ? s.open.get(own.id) : undefined;
    const file = w === undefined || !s.began || s.loading > 0;
    if ((w === undefined || w.reflects) && (!file || s.reflects)) return;
    if (VITEST.test(firstFrame(this.identified, 6, false) ?? '')) return;
    if (w !== undefined) w.reflects = true;
    if (file) s.reflects = true;
  }

  /**
   * Notes which test added each listener of an emitter; an emit that reaches the listener of a closed test runs
   * as that test's code. Once per host.
   */
  hear(proto: EventEmitter) {
    const shared = this.host.__alibi_state;
    if (shared.heard !== undefined) return;
    const heard = (shared.heard = new WeakMap());
    const whose = (shared.whose ??= new AsyncLocalStorage());
    const add = proto.addListener;
    const prepend = proto.prependListener;
    const emit = proto.emit;
    const owned = (listener: unknown) => {
      const own = whose.getStore();
      if (own !== undefined && typeof listener === 'function')
        heard.set(listener, own);
    };
    const on: EventEmitter['addListener'] = function (
      this: EventEmitter,
      type,
      listener,
    ) {
      owned(listener);
      return add.call(this, type, listener);
    };
    proto.addListener = on;
    proto.on = on;
    proto.prependListener = function (this: EventEmitter, type, listener) {
      owned(listener);
      return prepend.call(this, type, listener);
    };
    proto.emit = function (this: EventEmitter, type, ...args) {
      const s = shared.current;
      if (s.open.size > 0 && !s.stray)
        for (const l of this.rawListeners(type)) {
          const own = heard.get(l);
          if (own?.done === true)
            return whose.run(own, () => emit.call(this, type, ...args));
        }
      return emit.call(this, type, ...args);
    };
  }

  /** A read that counts, where a marker would go. */
  read(kind: FsKind, path: string) {
    const key = fsKey(kind, path);
    for (const w of at(this.s)) w.reads.add(key);
  }

  /** A call that may touch the disk and whose path alibi cannot learn, where a read would go. */
  unseen(via: string) {
    for (const w of at(this.s)) w.unseen.add(via);
  }

  /** A path read outside the workspace, kept unless vitest's own code read it. */
  outside(path: string) {
    const by = firstFrame(this.outside, 32, true);
    if (!VITEST.test(by ?? '')) this.s.outside.add(path);
  }

  /** A path the file's run wrote, renamed or removed, whatever window is open. */
  wrote(path: string) {
    this.s.wrote.add(path);
  }

  /** Bits 1 read, 2 write, 4 property write, taken in that order. */
  access(key: string, bits: number) {
    const s = this.s;
    if (s.open.size > 0 && !s.stray) this.late(s);
    if (bits & 1) note(s, key, 'read');
    if (bits & 2) note(s, key, 'write');
    if (bits & 4) note(s, key, 'touch');
  }

  /**
   * Notes the import where it is called, before its specifier is evaluated, and takes its promise once it is made:
   * the load window stays open until the promise settles. What it hands back settles as the promise does, and a
   * rejection nobody handles is unhandled there, as it would be on the promise.
   */
  dyn(
    key: string,
    specifier?: unknown,
  ): <T>(loading: Promise<T>) => Promise<T> {
    const noted = this.s;
    const named = typeof specifier === 'string';
    for (const w of noted.open.size > 0 ? noted.open.values() : [noted.file]) {
      w.dyn.add(named ? `${key}\n${specifier}` : key);
      if (!named) w.unnamed = true;
    }
    return <T>(loading: Promise<T>): Promise<T> => {
      if (typeof (loading as { then?: unknown } | null)?.then !== 'function')
        return loading;
      const s = this.s;
      s.loading++;
      return loading.then(
        (value) => {
          s.loading--;
          return value;
        },
        (error: unknown) => {
          s.loading--;
          throw error;
        },
      );
    };
  }

  collected() {
    this.s.began = true;
  }

  openTest(id: string) {
    const s = this.s;
    s.open.set(id, win());
    if (s.open.size > 1) s.overlaps.push([...s.open.keys()]);
  }

  /** Closes a test's window and hands out what it collected; `undefined` when it was not open. */
  closeTest(
    id: string,
    timedOut: boolean,
    ended?: Ended,
  ): TestWindow | undefined {
    const s = this.s;
    const w = s.open.get(id);
    if (w === undefined) return undefined;
    s.open.delete(id);
    const own = s.owns.get(id);
    if (own !== undefined) own.done = true;
    return {
      fns: [...w.fns],
      dyn: [...w.dyn],
      unnamed: w.unnamed ? 1 : 0,
      access: entries(w.access),
      timedOut: timedOut ? 1 : 0,
      ...(w.reads.size > 0 ? { reads: [...w.reads] } : {}),
      ...(w.reflects ? { reflects: 1 as const } : {}),
      ...(ended !== undefined ? { ended } : {}),
      ...(w.unseen.size > 0 ? { unseen: [...w.unseen].sort() } : {}),
    };
  }

  hookStart(suite: string, phase: 'before' | 'after') {
    const s = this.s;
    if (s.phases > 0) s.hooksOverlap = true;
    s.phases++;
    const key = `${suite}@${phase}`;
    s.hook = s.hooks.get(key) ?? new Map();
    s.hooks.set(key, s.hook);
  }

  hookEnd() {
    this.s.phases--;
    this.s.hook = undefined;
  }

  /** What the file collected, with test ids as the recorder saw them in `overlaps`. */
  fileOut(): {
    file: { fns: string[]; dyn: string[] };
    hooks: HookEntry[];
    overlaps: string[][];
    stray: 0 | 1;
    hooksOverlap: 0 | 1;
    modulesBefore: number;
    reads: string[];
    wrote: string[];
    reflects?: 1;
    outside?: string[];
    unseen?: string[];
  } {
    const s = this.s;
    return {
      file: { fns: [...s.file.fns], dyn: [...s.file.dyn] },
      hooks: [...s.hooks].map(([key, access]): HookEntry => {
        const cut = key.lastIndexOf('@');
        const phase = key.slice(cut + 1) === 'before' ? 'before' : 'after';
        return [key.slice(0, cut), phase, entries(access)];
      }),
      overlaps: s.overlaps.map((o) => [...o]),
      stray: s.stray ? 1 : 0,
      hooksOverlap: s.hooksOverlap ? 1 : 0,
      modulesBefore: s.modulesBefore,
      reads: [...s.file.reads],
      wrote: [...s.wrote],
      ...(s.reflects ? { reflects: 1 as const } : {}),
      ...(s.outside.size > 0 ? { outside: [...s.outside].sort() } : {}),
      ...(s.file.unseen.size > 0 ? { unseen: [...s.file.unseen].sort() } : {}),
    };
  }
}

const nested = (base: string, p: string): string | undefined => {
  if (p === base) return '.';
  const prefix = base.endsWith(sep) ? base : base + sep;
  return p.startsWith(prefix) ? p.slice(prefix.length) : undefined;
};

/** Whether a path that does not count lies outside the workspace root and under no `node_modules` folder. */
export const outsideRoot = (root: string, path: string): boolean => {
  const p = resolve(path);
  const base = resolve(root);
  return (
    !p.split(sep).includes('node_modules') &&
    p !== base &&
    !p.startsWith(base.endsWith(sep) ? base : base + sep)
  );
};

/**
 * Which paths count, and as what: a path inside the workspace root and under no `node_modules` folder,
 * judged on its spelling and, when that lies outside the root, on its real path, the real path of each
 * folder looked up once. The answer is relative to the real root, with `/`; `undefined`: it does not count.
 */
export function counted(
  root: string,
  real: (path: string) => string = realpathSync.native,
): (path: string) => string | undefined {
  const spelled = resolve(root);
  const realOr = (p: string) => {
    try {
      return real(p);
    } catch {
      return undefined;
    }
  };
  const realRoot = realOr(spelled) ?? spelled;
  const roots = realRoot === spelled ? [spelled] : [spelled, realRoot];
  const folders = new Map<string, string>();
  const folder = (dir: string): string => {
    let got = folders.get(dir);
    if (got === undefined) {
      const up = dirname(dir);
      got =
        realOr(dir) ?? (up === dir ? dir : resolve(folder(up), basename(dir)));
      folders.set(dir, got);
    }
    return got;
  };
  const relative = (rel: string) => {
    const parts = rel === '.' ? [] : rel.split(sep);
    return parts.includes('node_modules') ? undefined : parts.join('/') || '.';
  };
  return (path) => {
    const p = resolve(path);
    for (const base of roots) {
      const rel = nested(base, p);
      if (rel !== undefined) return relative(rel);
    }
    if (p.split(sep).includes('node_modules')) return undefined;
    const rel = nested(realRoot, resolve(folder(dirname(p)), basename(p)));
    return rel === undefined ? undefined : relative(rel);
  };
}
