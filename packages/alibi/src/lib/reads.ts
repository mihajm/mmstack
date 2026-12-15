import fs from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compileFunction, constants } from 'node:vm';

/**
 * `stat`: what `stat`, `lstat` and `fstat` give; `link`: the text a link holds; `real`: where the path leads,
 * every link on the way followed.
 */
export type ReadKind =
  | 'content'
  | 'listing'
  | 'presence'
  | 'stat'
  | 'link'
  | 'real'
  | 'write'
  | 'unseen';

/**
 * `recursive`: the fact covers the whole subtree under `path`. `via`: the wrapped member that saw it. `unseen`: a
 * call that may touch the disk and whose path alibi cannot learn; its `path` is empty.
 */
export type ReadEvent = {
  kind: ReadKind;
  path: string;
  recursive: boolean;
  via: string;
};

export type ReadSink = (event: ReadEvent) => void;

type Arg = 'path' | 'fd' | 'either';
/** The last element is the fact's recursion: a constant, or the index of a boolean argument. */
type Step = readonly [
  kind: ReadKind,
  at: number,
  arg: Arg,
  recursive?: boolean | number,
];

const P = (
  kind: ReadKind,
  at = 0,
  recursive: boolean | number = false,
): Step => [kind, at, 'path', recursive];
const F = (kind: ReadKind): Step => [kind, 0, 'fd'];
const E = (kind: ReadKind): Step => [kind, 0, 'either'];

/** Every function of node's fs binding that touches a path or a descriptor, by name. */
export const BINDING: Readonly<Record<string, readonly Step[]>> = {
  access: [P('presence')],
  existsSync: [P('presence')],
  internalModuleStat: [P('presence')],
  stat: [P('stat')],
  lstat: [P('stat')],
  statfs: [P('presence')],
  realpath: [P('real')],
  readlink: [P('link')],
  legacyMainResolve: [P('presence')],
  fstat: [F('stat')],
  getFormatOfExtensionlessFile: [P('content')],
  readFileUtf8: [E('content')],
  read: [F('content')],
  readBuffers: [F('content')],
  readdir: [P('listing')],
  readdirRecursive: [P('listing', 0, true)],
  open: [],
  openFileHandle: [],
  close: [],
  mkdtemp: [],
  mkstemp: [],
  rename: [P('write'), P('write', 1)],
  link: [P('write'), P('write', 1)],
  symlink: [P('write', 1)],
  rmdir: [P('write')],
  rmSync: [P('write', 0, 2)],
  mkdir: [P('write')],
  unlink: [P('write')],
  copyFile: [P('content'), P('write', 1)],
  chmod: [P('write')],
  chown: [P('write')],
  lchown: [P('write')],
  utimes: [P('write')],
  lutimes: [P('write')],
  writeFileUtf8: [E('write')],
  writeBuffer: [F('write')],
  writeBuffers: [F('write')],
  writeString: [F('write')],
  ftruncate: [F('write')],
  fchmod: [F('write')],
  fchown: [F('write')],
  futimes: [F('write')],
  cpSyncCheckPaths: [P('presence'), P('presence', 1)],
  cpSyncOverrideFile: [P('content'), P('write', 1)],
  cpSyncCopyDir: [
    P('content', 0, true),
    P('listing', 0, true),
    P('write', 1, true),
  ],
};

/** Members of the binding that see no path, with the reason. */
export const NOT_READS: Readonly<Record<string, string>> = {
  fsync:
    'flushes what was written through a descriptor; a read sees nothing new',
  fdatasync:
    'flushes what was written through a descriptor; a read sees nothing new',
  FSReqCallback:
    'the request object of a callback call; the call itself is wrapped',
  StatWatcher: 'watchFile; a watch is not a read',
};

const JOBS: Readonly<Record<string, readonly Step[]>> = {
  'ReadFileJob.run': [P('content')],
  'WriteFileJob.run': [P('write')],
  CpDirJob: [P('content', 0, true), P('listing', 0, true), P('write', 1, true)],
  'FileHandle.close': [],
};

/** The binding's classes, by the member names of `JOBS` they hold. */
const CLASSES = ['ReadFileJob', 'WriteFileJob', 'CpDirJob', 'FileHandle'];

const DIR = ['read', 'readSync', 'entries', Symbol.asyncIterator] as const;

type Saved = { owner: object; key: PropertyKey; desc: PropertyDescriptor };

type State = {
  sink: ReadSink | undefined;
  depth: number;
  dropped: number;
  fds: Map<number, string>;
  recursive: WeakMap<object, boolean>;
  saved: Saved[];
  /** The binding's mark of a call that answers with a promise. */
  promised?: unknown;
  /** The path of the public call running now, for a job of the binding that names none. */
  pending: string | undefined;
};

type Binding = Record<string | symbol, unknown>;

const KEY = Symbol.for('mmstack.alibi.reads');

/** node's fs binding, or `undefined` when this process cannot reach it. */
export function binding(): Binding | undefined {
  const get = (process as { binding?: (name: string) => unknown }).binding;
  if (typeof get !== 'function') return undefined;
  try {
    const b = get.call(process, 'fs');
    return typeof b === 'object' && b !== null ? (b as Binding) : undefined;
  } catch {
    return undefined;
  }
}

/** The state lives on the binding: one per thread, shared by every vm context of it. */
const stateOf = (b: Binding) => b[KEY] as State | undefined;

const decoder = new TextDecoder();

function pathOf(raw: unknown): string | undefined {
  const text =
    typeof raw === 'string'
      ? raw
      : ArrayBuffer.isView(raw)
        ? decoder.decode(raw)
        : undefined;
  return text === undefined || text === '' ? undefined : resolve(text);
}

function emit(
  s: State,
  kind: ReadKind,
  path: string | undefined,
  recursive: boolean,
  via: string,
) {
  const sink = s.sink;
  if (path === undefined || sink === undefined) return;
  s.depth++;
  try {
    sink({ kind, path, recursive, via });
  } catch {
    s.dropped++;
  } finally {
    s.depth--;
  }
}

function unseen(s: State, via: string) {
  const sink = s.sink;
  if (sink === undefined) return;
  s.depth++;
  try {
    sink({ kind: 'unseen', path: '', recursive: false, via });
  } catch {
    s.dropped++;
  } finally {
    s.depth--;
  }
}

function steps(
  s: State,
  via: string,
  list: readonly Step[],
  args: readonly unknown[],
) {
  for (const [kind, at, arg, rec = false] of list) {
    const raw = args[at];
    const path =
      arg === 'path' || (arg === 'either' && typeof raw !== 'number')
        ? pathOf(raw)
        : typeof raw === 'number'
          ? s.fds.get(raw)
          : undefined;
    emit(
      s,
      kind,
      path,
      typeof rec === 'number' ? args[rec] === true : rec,
      via,
    );
  }
}

const { O_WRONLY, O_RDWR, O_CREAT, O_TRUNC } = fs.constants;

function opened(
  s: State,
  via: string,
  args: readonly unknown[],
): string | undefined {
  const path = pathOf(args[0]);
  const flags = typeof args[1] === 'number' ? args[1] : 0;
  const access = flags & (O_WRONLY | O_RDWR);
  if (access !== O_WRONLY) emit(s, 'content', path, false, via);
  if (access !== 0 || (flags & (O_CREAT | O_TRUNC)) !== 0)
    emit(s, 'write', path, false, via);
  return path;
}

const thenable = (v: unknown): v is PromiseLike<unknown> =>
  typeof (v as { then?: unknown } | null)?.then === 'function';

/** Hands the call's result to `use`: the return value, a promise's value, or a callback request's. */
function result(
  b: Binding,
  args: readonly unknown[],
  r: unknown,
  use: (v: unknown) => void,
) {
  const last = args[args.length - 1];
  const guarded = (v: unknown) => {
    try {
      use(v);
    } catch {
      return;
    }
  };
  if (last !== undefined && last === b['kUsePromises']) {
    if (thenable(r)) r.then(guarded, () => undefined);
    return;
  }
  const req = last as { oncomplete?: unknown } | null;
  if (
    typeof req === 'object' &&
    req !== null &&
    typeof req.oncomplete === 'function'
  ) {
    const done = req.oncomplete as (...a: unknown[]) => unknown;
    req.oncomplete = function (this: unknown, ...a: unknown[]) {
      if (a[0] == null) guarded(a[1]);
      return Reflect.apply(done, this, a);
    };
    return;
  }
  guarded(r);
}

function remember(s: State, fd: unknown, path: string | undefined) {
  if (typeof fd === 'number' && path !== undefined) s.fds.set(fd, path);
}

/** `before` may answer the arguments to call with; `after` sees the result. Neither may throw into the call. */
type Hook = {
  before?: (
    s: State,
    via: string,
    self: unknown,
    args: readonly unknown[],
  ) => unknown[] | void;
  after?: (
    s: State,
    b: Binding,
    via: string,
    self: unknown,
    args: readonly unknown[],
    r: unknown,
  ) => void;
};

const plain = (list: readonly Step[]): Hook => ({
  before: (s, via, _self, args) => steps(s, via, list, args),
});

const fdOf = (self: unknown) => (self as { fd?: unknown } | null)?.fd;

/**
 * A job of the binding reads or writes the path its `run` is handed, or, where node hands the path to the job's
 * constructor instead (26.15), the path of the public call running now; with neither, the call is unseen.
 */
const job = (kind: ReadKind): Hook => ({
  before: (s, via, _self, args) => {
    const path = pathOf(args[0]) ?? s.pending;
    if (path === undefined) unseen(s, via);
    else emit(s, kind, path, false, via);
  },
});

/** Any call alibi cannot read a path from: a binding member or class method that is not in the table. */
const blindCall: Hook = { before: (s, via) => unseen(s, via) };

const SPECIAL: Readonly<Record<string, Hook>> = {
  open: {
    before: (s, via, _self, args) => void opened(s, via, args),
    after: (s, b, _via, _self, args, r) =>
      result(b, args, r, (fd) => remember(s, fd, pathOf(args[0]))),
  },
  openFileHandle: {
    before: (s, via, _self, args) => void opened(s, via, args),
    after: (s, b, _via, _self, args, r) =>
      result(b, args, r, (h) => remember(s, fdOf(h), pathOf(args[0]))),
  },
  close: {
    before: (s, _via, _self, args) =>
      void (typeof args[0] === 'number' && s.fds.delete(args[0])),
  },
  mkdtemp: {
    after: (s, b, via, _self, args, r) =>
      result(b, args, r, (made) => emit(s, 'write', pathOf(made), false, via)),
  },
  mkstemp: {
    after: (s, b, via, _self, args, r) =>
      result(b, args, r, (made) => {
        const [raw, fd] = made as readonly [unknown, unknown];
        const path = pathOf(raw);
        emit(s, 'write', path, false, via);
        remember(s, fd, path);
      }),
  },
  'ReadFileJob.run': job('content'),
  'WriteFileJob.run': job('write'),
  'FileHandle.close': {
    before: (s, _via, self) => {
      const fd = fdOf(self);
      if (typeof fd === 'number') s.fds.delete(fd);
    },
  },
};

const hookOf = (name: string, list: readonly Step[]) =>
  STATS[name] ?? SPECIAL[name] ?? plain(list);

type Site = { getFunctionName(): string | null; getFileName(): unknown };

/** The frames above this call, as V8 hands them out; empty when this realm keeps them from us. */
function frames(): Site[] {
  const E = Error as ErrorConstructor & {
    prepareStackTrace?: (e: Error, sites: Site[]) => unknown;
  };
  const limit = E.stackTraceLimit;
  const shape = E.prepareStackTrace;
  try {
    E.stackTraceLimit = 12;
    E.prepareStackTrace = (_e, sites) => sites;
    const got: unknown = new Error().stack;
    return Array.isArray(got) ? (got as Site[]) : [];
  } catch {
    return [];
  } finally {
    E.stackTraceLimit = limit;
    E.prepareStackTrace = shape;
  }
}

const fsFrame = (f: Site | undefined, names: readonly string[]) =>
  f !== undefined &&
  f.getFileName() === 'node:fs' &&
  names.includes(f.getFunctionName() ?? '');

/**
 * node's own `realpath` walks a path with `lstat` (and `stat` for a link), called from `realpathSync`, or from
 * `LOOP` and `gotStat` through the public callback functions. Its module resolver walks that way too.
 */
function walking(): boolean {
  const all = frames();
  const at = all.findIndex((f) => {
    const file = f.getFileName();
    return typeof file === 'string' && file.startsWith('node:');
  });
  if (at < 0) return false;
  return (
    fsFrame(all[at], ['realpathSync']) ||
    (fsFrame(all[at], ['lstat', 'stat']) &&
      fsFrame(all[at + 1], ['LOOP', 'gotStat']))
  );
}

const promised = (s: State, args: readonly unknown[]) =>
  args[2] !== undefined && args[2] === s.promised;

/**
 * Whether a call of the binding's `stat`, `lstat` or `fstat` is a read of what they give. node's own walk asks
 * `lstat` with `bigint` and never through a promise; `readFileSync` asks `fstat` with its last argument set.
 * Those stay presence: the walk's result is its own read, and the bytes read are a content read.
 */
const STAT_READ: Readonly<
  Record<string, (s: State, args: readonly unknown[]) => boolean>
> = {
  stat: (s, args) => promised(s, args) || args[1] === true || !walking(),
  lstat: (s, args) => promised(s, args) || args[1] !== true || !walking(),
  fstat: (_s, args) => args[3] !== true,
};

const STATS: Readonly<Record<string, Hook>> = Object.fromEntries(
  Object.entries(STAT_READ).map(([name, read]) => [
    name,
    {
      before: (s, via, _self, args) => {
        const raw = args[0];
        const path =
          name === 'fstat'
            ? typeof raw === 'number'
              ? s.fds.get(raw)
              : undefined
            : pathOf(raw);
        emit(s, read(s, args) ? 'stat' : 'presence', path, false, via);
      },
    } satisfies Hook,
  ]),
);

function save(
  s: State,
  owner: object,
  key: PropertyKey,
): PropertyDescriptor | undefined {
  const desc = Object.getOwnPropertyDescriptor(owner, key);
  if (desc === undefined || typeof desc.value !== 'function') return undefined;
  s.saved.push({ owner, key, desc });
  return desc;
}

/** Replaces a function-valued property by a proxy of it; descriptor, `name`, `length` and `this` stay. */
function wrap(
  s: State,
  b: Binding,
  owner: object,
  key: PropertyKey,
  via: string,
  hook: Hook,
) {
  const desc = save(s, owner, key);
  if (desc === undefined) return;
  const target = desc.value as (...a: unknown[]) => unknown;
  const proxy = new Proxy(target, {
    apply(fn, self, args: unknown[]) {
      if (s.sink === undefined || s.depth > 0)
        return Reflect.apply(fn, self, args);
      let next: unknown[] | void = undefined;
      try {
        next = hook.before?.(s, via, self, args);
      } catch {
        next = undefined;
      }
      const r = Reflect.apply(fn, self, next ?? args);
      try {
        hook.after?.(s, b, via, self, args, r);
      } catch {
        return r;
      }
      return r;
    },
  });
  Object.defineProperty(owner, key, { ...desc, value: proxy });
}

/** A class whose instances name their paths only to the constructor. */
function wrapClass(s: State, b: Binding, key: string, list: readonly Step[]) {
  const desc = save(s, b, key);
  if (desc === undefined) return;
  const target = desc.value as new (...a: unknown[]) => object;
  const proxy: typeof target = new Proxy(target, {
    construct(cls, args: unknown[], next): object {
      if (s.sink !== undefined && s.depth === 0) {
        try {
          steps(s, key, list, args);
        } catch {
          s.dropped++;
        }
      }
      return Reflect.construct(
        cls,
        args,
        next === proxy ? cls : next,
      ) as object;
    },
  });
  Object.defineProperty(b, key, { ...desc, value: proxy });
}

function dirPath(self: unknown): string | undefined {
  try {
    return pathOf((self as { path?: unknown }).path);
  } catch {
    return undefined;
  }
}

const recursiveOpt = (o: unknown) =>
  (o as { recursive?: unknown } | null)?.recursive === true;

const listed = (s: State, via: string, args: readonly unknown[]) =>
  emit(s, 'listing', pathOf(args[0]), recursiveOpt(args[1]), via);

/** The recursion an opened `Dir` was asked for, kept for its reads. */
const mark = (s: State, args: readonly unknown[], dir: unknown) => {
  if (typeof dir === 'object' && dir !== null)
    s.recursive.set(dir, recursiveOpt(args[1]));
};

const urlPath = (raw: unknown) =>
  raw instanceof URL && raw.protocol === 'file:'
    ? pathOf(fileURLToPath(raw))
    : pathOf(raw);

/** The walk of node's own `realpath` reaches the binding as one `lstat` per segment, never as `realpath`. */
const walked: Hook = {
  before: (s, via, _self, args) =>
    emit(s, 'real', urlPath(args[0]), false, via),
};

const PUBLIC: Readonly<Record<string, Hook>> = {
  'fs.opendir': {
    before: (s, via, _self, args) => {
      listed(s, via, args);
      const at = typeof args[1] === 'function' ? 1 : 2;
      const cb = args[at];
      if (typeof cb !== 'function') return;
      const next = [...args];
      next[at] = function (this: unknown, ...a: unknown[]) {
        if (a[0] == null) mark(s, args, a[1]);
        return Reflect.apply(cb as (...x: unknown[]) => unknown, this, a);
      };
      return next;
    },
  },
  'fs.opendirSync': {
    before: (s, via, _self, args) => listed(s, via, args),
    after: (s, _b, _via, _self, args, dir) => mark(s, args, dir),
  },
  'promises.opendir': {
    before: (s, via, _self, args) => listed(s, via, args),
    after: (s, _b, _via, _self, args, r) => {
      if (thenable(r))
        r.then(
          (d) => mark(s, args, d),
          () => undefined,
        );
    },
  },
  'fs.openAsBlob': {
    before: (s, via, _self, args) =>
      emit(s, 'content', pathOf(args[0]), false, via),
  },
  'fs.openAsBlobSync': {
    before: (s, via, _self, args) =>
      emit(s, 'content', pathOf(args[0]), false, via),
  },
  'fs.realpathSync': walked,
  'fs.realpath': walked,
};

const dirRead: Hook = {
  before: (s, via, self) => {
    const known =
      typeof self === 'object' && self !== null
        ? s.recursive.get(self)
        : undefined;
    emit(s, 'listing', dirPath(self), known ?? true, via);
  },
};

/** The public entry points that reach no function of the binding, by name, and `Dir`'s reads. */
function wrapPublic(s: State, b: Binding, leave: ReadonlySet<string>) {
  const owners: Record<string, [object, string]> = {
    'fs.opendir': [fs, 'opendir'],
    'fs.opendirSync': [fs, 'opendirSync'],
    'promises.opendir': [fs.promises, 'opendir'],
    'fs.openAsBlob': [fs, 'openAsBlob'],
    'fs.openAsBlobSync': [fs, 'openAsBlobSync'],
    'fs.realpathSync': [fs, 'realpathSync'],
    'fs.realpath': [fs, 'realpath'],
  };
  for (const [via, hook] of Object.entries(PUBLIC)) {
    const at = owners[via];
    if (at !== undefined && !leave.has(via))
      wrap(s, b, at[0], at[1], via, hook);
  }
  for (const k of DIR) {
    const via = `Dir.${typeof k === 'symbol' ? '[Symbol.asyncIterator]' : k}`;
    if (!leave.has(via)) wrap(s, b, fs.Dir.prototype, k, via, dirRead);
  }
}

/** The public calls that start a job of the binding: while one runs, the path it names is the job's. */
function wrapPending(s: State, leave: ReadonlySet<string>) {
  const owners: Record<string, [object, string]> = {
    'fs.readFile': [fs, 'readFile'],
    'fs.writeFile': [fs, 'writeFile'],
    'fs.appendFile': [fs, 'appendFile'],
    'promises.readFile': [fs.promises, 'readFile'],
    'promises.writeFile': [fs.promises, 'writeFile'],
    'promises.appendFile': [fs.promises, 'appendFile'],
  };
  for (const [via, [owner, key]] of Object.entries(owners)) {
    if (leave.has(via)) continue;
    const desc = save(s, owner, key);
    if (desc === undefined) continue;
    const proxy = new Proxy(desc.value as (...a: unknown[]) => unknown, {
      apply(fn, self, args: unknown[]) {
        if (s.sink === undefined || s.depth > 0)
          return Reflect.apply(fn, self, args);
        const before = s.pending;
        try {
          s.pending = urlPath(args[0]);
        } catch {
          s.pending = undefined;
        }
        try {
          return Reflect.apply(fn, self, args);
        } finally {
          s.pending = before;
        }
      },
    });
    Object.defineProperty(owner, key, { ...desc, value: proxy });
  }
}

/** Every function of the binding, and every method of its classes, that the table does not know: unseen calls. */
function wrapUnknown(s: State, b: Binding, leave: ReadonlySet<string>) {
  for (const name of unknownMembers()) {
    if (leave.has(name)) continue;
    const member = b[name];
    if (!/^[A-Z]/.test(name)) {
      wrap(s, b, b, name, name, blindCall);
      continue;
    }
    const proto = (member as { prototype?: object }).prototype;
    if (proto === undefined) continue;
    for (const m of Object.getOwnPropertyNames(proto)) {
      const via = `${name}.${m}`;
      if (m === 'constructor' || leave.has(via)) continue;
      const d = Object.getOwnPropertyDescriptor(proto, m);
      if (typeof d?.value === 'function') wrap(s, b, proto, m, via, blindCall);
    }
  }
}

function wrapAll(s: State, b: Binding, leave: ReadonlySet<string>) {
  for (const [name, list] of Object.entries(BINDING))
    if (!leave.has(name)) wrap(s, b, b, name, name, hookOf(name, list));
  for (const name of CLASSES) {
    const cls = b[name];
    if (typeof cls !== 'function') continue;
    const proto = (cls as { prototype?: object }).prototype;
    if (name === 'CpDirJob') {
      if (!leave.has(name)) wrapClass(s, b, name, JOBS[name] ?? []);
      continue;
    }
    const method = name === 'FileHandle' ? 'close' : 'run';
    const via = `${name}.${method}`;
    if (proto !== undefined && !leave.has(via))
      wrap(s, b, proto, method, via, hookOf(via, JOBS[via] ?? []));
  }
  wrapUnknown(s, b, leave);
  wrapPublic(s, b, leave);
  wrapPending(s, leave);
  syncBuiltinESMExports();
}

/**
 * Wraps every function of node's fs binding and the public entry points that do not reach it, and
 * sends each disk access to `sink`. A second call keeps the wrap and swaps the sink. `leave` names
 * members not to wrap (the self-test's way to prove it notices a gap). The binding is the one of
 * this thread: a worker thread installs its own.
 */
export function install(sink: ReadSink, leave: readonly string[] = []): void {
  const b = binding();
  if (b === undefined)
    throw new Error(
      'node:fs binding is not reachable: process.binding is gone',
    );
  const have = stateOf(b);
  if (have !== undefined) {
    have.sink = sink;
    return;
  }
  const s: State = {
    sink,
    depth: 0,
    dropped: 0,
    fds: new Map(),
    recursive: new WeakMap(),
    saved: [],
    promised: b['kUsePromises'],
    pending: undefined,
  };
  Object.defineProperty(b, KEY, {
    value: s,
    configurable: true,
    enumerable: false,
    writable: false,
  });
  wrapAll(s, b, new Set(leave));
}

/** Puts back every property the wrap replaced, as it was. A proxy someone kept passes through. */
export function uninstall(): void {
  const b = binding();
  const s = b === undefined ? undefined : stateOf(b);
  if (b === undefined || s === undefined) return;
  s.sink = undefined;
  for (const { owner, key, desc } of s.saved.reverse())
    Object.defineProperty(owner, key, desc);
  s.saved = [];
  s.fds.clear();
  s.pending = undefined;
  delete b[KEY];
  syncBuiltinESMExports();
}

export const installed = (): boolean => {
  const b = binding();
  return b !== undefined && stateOf(b) !== undefined;
};

/** How many events a throwing sink lost since install. */
export const dropped = (): number => {
  const b = binding();
  return (b === undefined ? undefined : stateOf(b))?.dropped ?? 0;
};

/** The caller's filter: `path` lies inside `root` and under no `node_modules` folder. */
export function inside(root: string, path: string): boolean {
  const base = resolve(root);
  const p = resolve(path);
  if (p !== base && !p.startsWith(base.endsWith(sep) ? base : base + sep))
    return false;
  return !p.slice(base.length).split(sep).includes('node_modules');
}

/** Function members of this node's binding that neither the table nor the list of non-reads knows. */
export function unknownMembers(): string[] {
  const b = binding();
  if (b === undefined) return ['process.binding'];
  const known = new Set([
    ...Object.keys(BINDING),
    ...Object.keys(NOT_READS),
    ...CLASSES,
  ]);
  return Object.getOwnPropertyNames(b).filter(
    (k) => typeof b[k] === 'function' && !known.has(k),
  );
}

type Want = readonly [kind: ReadKind, path: string, recursive?: boolean];
/** `never`: events that must not arrive. */
type Case = readonly [
  name: string,
  run: () => unknown,
  want: readonly Want[],
  never?: readonly Want[],
];

const settle = () => new Promise<void>((done) => setImmediate(done));

const drain = (stream: NodeJS.ReadableStream) =>
  new Promise<void>((done, fail) => {
    stream.on('data', () => undefined);
    stream.on('error', fail);
    stream.on('end', () => done());
  });

const ended = (
  stream: NodeJS.WritableStream & { on(e: 'close', f: () => void): unknown },
) =>
  new Promise<void>((done) => {
    stream.on('close', done);
    stream.end('x');
  });

/** node's own `import()`, also where a module runner compiled this file without an import callback. */
const nativeImport = compileFunction('return import(u)', ['u'], {
  importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
}) as (url: string) => Promise<unknown>;

function cases(at: string): Case[] {
  const file = `${at}/known.txt`;
  const dir = `${at}/known`;
  const j = (name: string) => `${at}/${name}`;
  const req = createRequire(j('req.cjs'));
  const fsp = fs.promises;
  const handle = async (
    use: (h: fs.promises.FileHandle) => Promise<unknown>,
  ) => {
    const h = await fsp.open(file);
    try {
      await use(h);
    } finally {
      await h.close();
    }
  };
  const content: readonly Want[] = [['content', file]];
  const listing: readonly Want[] = [['listing', dir, false]];
  const presence: readonly Want[] = [['presence', file]];
  const stat: readonly Want[] = [['stat', file]];
  const link = `${at}/link`;
  const real: readonly Want[] = [['real', link]];
  const walked: readonly Want[] = [
    ['stat', at],
    ['stat', link],
    ['stat', file],
  ];
  return [
    ['readFileSync utf8', () => fs.readFileSync(file, 'utf8'), content],
    [
      'readFileSync buffer',
      () => fs.readFileSync(file),
      content,
      [['stat', file]],
    ],
    [
      'readFile callback',
      () => new Promise((done) => fs.readFile(file, done)),
      content,
    ],
    ['promises.readFile', () => fsp.readFile(file, 'utf8'), content],
    ['createReadStream', () => drain(fs.createReadStream(file)), content],
    [
      'FileHandle.read',
      () => handle((h) => h.read(Buffer.alloc(4), 0, 4, 0)),
      content,
    ],
    ['FileHandle.readFile', () => handle((h) => h.readFile()), content],
    [
      'FileHandle.createReadStream',
      () => handle((h) => drain(h.createReadStream({ autoClose: false }))),
      content,
    ],
    [
      'openSync + readSync',
      () => {
        const fd = fs.openSync(file, 'r');
        try {
          fs.readSync(fd, Buffer.alloc(4), 0, 4, 0);
        } finally {
          fs.closeSync(fd);
        }
      },
      content,
    ],
    ['openAsBlob', async () => (await fs.openAsBlob(file)).text(), content],
    ['readdirSync', () => fs.readdirSync(dir), listing],
    [
      'readdirSync recursive',
      () => fs.readdirSync(dir, { recursive: true }),
      [['listing', dir, true]],
    ],
    [
      'readdir callback',
      () => new Promise((done) => fs.readdir(dir, done)),
      listing,
    ],
    ['promises.readdir', () => fsp.readdir(dir), listing],
    [
      'opendirSync',
      () => {
        const d = fs.opendirSync(dir);
        while (d.readSync() !== null);
        d.closeSync();
      },
      listing,
    ],
    [
      'promises.opendir',
      async () => {
        for await (const _ of await fsp.opendir(dir));
      },
      listing,
    ],
    ['globSync', () => fs.globSync('*', { cwd: dir }), [['listing', dir]]],
    ['existsSync', () => fs.existsSync(file), presence],
    ['statSync', () => fs.statSync(file), stat],
    ['statSync bigint', () => fs.statSync(file, { bigint: true }), stat],
    [
      'statSync not throwing',
      () => fs.statSync(j('none'), { throwIfNoEntry: false }),
      [['stat', j('none')]],
    ],
    ['stat callback', () => new Promise((done) => fs.stat(file, done)), stat],
    ['promises.stat', () => fsp.stat(file), stat],
    [
      'fstatSync',
      () => {
        const fd = fs.openSync(file, 'r');
        try {
          fs.fstatSync(fd);
        } finally {
          fs.closeSync(fd);
        }
      },
      stat,
    ],
    ['FileHandle.stat', () => handle((h) => h.stat()), stat],
    ['accessSync', () => fs.accessSync(file), presence],
    ['lstatSync', () => fs.lstatSync(link), [['stat', link]]],
    [
      'lstatSync bigint',
      () => fs.lstatSync(link, { bigint: true, throwIfNoEntry: true }),
      [['stat', link]],
    ],
    [
      'lstat callback',
      () => new Promise((done) => fs.lstat(link, { bigint: true }, done)),
      [['stat', link]],
    ],
    [
      'realpathSync',
      () => fs.realpathSync(link),
      [
        ['real', link],
        ['presence', link],
        ['link', link],
      ],
      walked,
    ],
    [
      'realpath callback',
      () => new Promise((done) => fs.realpath(link, done)),
      real,
      walked,
    ],
    ['realpathSync.native', () => fs.realpathSync.native(link), real],
    ['promises.realpath', () => fsp.realpath(link), real],
    ['readlinkSync', () => fs.readlinkSync(link), [['link', link]]],
    ['promises.readlink', () => fsp.readlink(link), [['link', link]]],
    [
      'cpSync',
      () => fs.cpSync(dir, j('copied'), { recursive: true }),
      [['content', dir, true]],
    ],
    ['require json', () => req(j('data.json')), [['content', j('data.json')]]],
    ['require cjs', () => req(j('mod.cjs')), [['content', j('mod.cjs')]]],
    [
      'import mjs',
      () => nativeImport(pathToFileURL(j('mod.mjs')).href),
      [['content', j('mod.mjs')]],
    ],
    [
      'writeFileSync',
      () => fs.writeFileSync(j('w1.txt'), 'x'),
      [['write', j('w1.txt')]],
    ],
    [
      'appendFileSync',
      () => fs.appendFileSync(j('w1.txt'), 'x'),
      [['write', j('w1.txt')]],
    ],
    [
      'promises.writeFile',
      () => fsp.writeFile(j('w2.txt'), 'x'),
      [['write', j('w2.txt')]],
    ],
    [
      'createWriteStream',
      () => ended(fs.createWriteStream(j('w3.txt'))),
      [['write', j('w3.txt')]],
    ],
    [
      'renameSync',
      () => fs.renameSync(j('w3.txt'), j('w4.txt')),
      [
        ['write', j('w3.txt')],
        ['write', j('w4.txt')],
      ],
    ],
    ['unlinkSync', () => fs.unlinkSync(j('w4.txt')), [['write', j('w4.txt')]]],
    ['mkdirSync', () => fs.mkdirSync(j('made')), [['write', j('made')]]],
    [
      'rmSync',
      () => fs.rmSync(j('made'), { recursive: true }),
      [['write', j('made'), true]],
    ],
    [
      'copyFileSync',
      () => fs.copyFileSync(file, j('w5.txt')),
      [
        ['content', file],
        ['write', j('w5.txt')],
      ],
    ],
  ];
}

/**
 * What the self-test found. `missed`: entry points whose read reached nothing alibi watches; the wrap cannot be
 * trusted while one is named. `coarse`: entry points alibi sees only as an unseen call, so a test that uses one
 * is not kept. `unknown`: members of the binding the table does not know; a call of one is unseen.
 */
export type SelfTest = {
  missed: string[];
  coarse: string[];
  unknown: string[];
};

/**
 * Reads one known file and one known folder, made in a fresh folder under `dir`, through every
 * family of public entry points, and sorts each entry point by what arrived: its expected events,
 * only an unseen call, or nothing. It installs the wrap for its own run and takes it off again,
 * so it runs where nothing is installed yet.
 */
export async function selfTest(
  dir: string,
  leave: readonly string[] = [],
): Promise<SelfTest> {
  if (binding() === undefined)
    return { missed: ['process.binding'], coarse: [], unknown: [] };
  if (installed())
    throw new Error('the reads self-test runs before the wrap is installed');
  const at = fs.realpathSync(fs.mkdtempSync(resolve(dir, 'reads-')));
  fs.writeFileSync(`${at}/known.txt`, 'known');
  fs.mkdirSync(`${at}/known/inner`, { recursive: true });
  fs.writeFileSync(`${at}/known/a.txt`, 'a');
  fs.writeFileSync(`${at}/known/inner/b.txt`, 'b');
  fs.writeFileSync(`${at}/data.json`, '{"a":1}');
  fs.writeFileSync(`${at}/mod.cjs`, 'module.exports = 1;');
  fs.writeFileSync(`${at}/mod.mjs`, 'export default 1;');
  fs.symlinkSync('known.txt', `${at}/link`);
  let seen: ReadEvent[] = [];
  const missed: string[] = [];
  const coarse: string[] = [];
  install((e) => void seen.push(e), leave);
  try {
    for (const [name, run, want, never = []] of cases(at)) {
      seen = [];
      try {
        await run();
      } catch (e) {
        missed.push(
          `${name}: threw ${e instanceof Error ? e.message : String(e)}`,
        );
        continue;
      }
      await settle();
      const arrived = ([kind, path, rec]: Want) =>
        seen.some(
          (e) =>
            e.kind === kind &&
            e.path === path &&
            (rec === undefined || e.recursive === rec),
        );
      if (never.some(arrived)) missed.push(name);
      else if (want.every(arrived)) continue;
      else if (seen.some((e) => e.kind === 'unseen')) coarse.push(name);
      else missed.push(name);
    }
  } finally {
    uninstall();
  }
  return { missed, coarse, unknown: unknownMembers() };
}
