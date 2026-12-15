import fs from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compileFunction, constants } from 'node:vm';
import {
  BINDING,
  NOT_READS,
  binding,
  dropped,
  inside,
  install,
  installed,
  selfTest,
  uninstall,
  unknownMembers,
  type ReadEvent,
  type ReadKind,
} from './reads';

const fsp = fs.promises;

const SCRATCH = '/tmp/alibi-reads/spec';
const WORKTREE = fileURLToPath(new URL('../../../../', import.meta.url));
const READS = fileURLToPath(new URL('./reads.ts', import.meta.url));

/** A fresh folder under the scratch folder; nothing is reused or removed. */
function scratch(kind: string): string {
  fs.mkdirSync(SCRATCH, { recursive: true });
  return fs.realpathSync(
    fs.mkdtempSync(join(SCRATCH, `${kind}-${process.pid}-`)),
  );
}
const settle = () => new Promise<void>((done) => setTimeout(done, 5));

async function seen(run: () => unknown): Promise<ReadEvent[]> {
  const out: ReadEvent[] = [];
  install((e) => void out.push(e));
  try {
    await run();
    await settle();
  } finally {
    uninstall();
  }
  return out;
}

afterEach(() => uninstall());

const fresh = () => scratch('unit');

type Row = readonly [
  member: string,
  run: (at: string) => unknown,
  want: readonly (readonly [ReadKind, string, boolean?])[],
];

const nativeImport = compileFunction('return import(u)', ['u'], {
  importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
}) as (u: string) => Promise<unknown>;

function layout(at: string) {
  fs.writeFileSync(`${at}/f.txt`, 'hello');
  fs.mkdirSync(`${at}/d/e`, { recursive: true });
  fs.writeFileSync(`${at}/d/e/x.txt`, 'x');
  fs.mkdirSync(`${at}/node_modules/legacy`, { recursive: true });
  fs.writeFileSync(`${at}/node_modules/legacy/package.json`, '{"main":"main"}');
  fs.writeFileSync(`${at}/node_modules/legacy/main.js`, 'module.exports = 1;');
  fs.writeFileSync(`${at}/package.json`, '{"type":"module"}');
  fs.writeFileSync(`${at}/imp.mjs`, 'import "legacy"; export default 1;');
  fs.writeFileSync(`${at}/extless`, 'export default 2;');
  fs.writeFileSync(`${at}/j.json`, '{"a":1}');
  fs.symlinkSync(`${at}/f.txt`, `${at}/ln`);
}

const withFd = (path: string, flags: string, use: (fd: number) => void) => {
  const fd = fs.openSync(path, flags);
  try {
    use(fd);
  } finally {
    fs.closeSync(fd);
  }
};

const ids = () => [process.getuid?.() ?? 0, process.getgid?.() ?? 0] as const;

type Mkstemp = (prefix: string) => { path: string; fd: number };
const mkstempSync = (fs as unknown as { mkstempSync?: Mkstemp }).mkstempSync;

const MKSTEMP_ROWS: readonly Row[] =
  mkstempSync === undefined
    ? []
    : [
        [
          'mkstemp',
          (at) => fs.closeSync(mkstempSync(`${at}/s-`).fd),
          [['write', 's-*']],
        ],
        [
          'read',
          (at) => {
            const { fd } = mkstempSync(`${at}/s-`);
            try {
              fs.readSync(fd, Buffer.alloc(2));
            } finally {
              fs.closeSync(fd);
            }
          },
          [['content', 's-*']],
        ],
      ];

const ROWS: readonly Row[] = [
  ...MKSTEMP_ROWS,
  ['access', (at) => fs.accessSync(`${at}/f.txt`), [['presence', 'f.txt']]],
  ['existsSync', (at) => fs.existsSync(`${at}/f.txt`), [['presence', 'f.txt']]],
  [
    'existsSync',
    (at) => fs.existsSync(Buffer.from(`${at}/f.txt`)),
    [['presence', 'f.txt']],
  ],
  [
    'internalModuleStat',
    (at) => createRequire(`${at}/r.cjs`)(`${at}/j.json`),
    [['presence', 'j.json']],
  ],
  ['stat', (at) => fs.statSync(`${at}/f.txt`), [['stat', 'f.txt']]],
  [
    'stat',
    (at) => fs.statSync(`${at}/f.txt`, { bigint: true }),
    [['stat', 'f.txt']],
  ],
  [
    'stat',
    (at) => fs.statSync(`${at}/none`, { throwIfNoEntry: false }),
    [['stat', 'none']],
  ],
  [
    'stat',
    (at) => new Promise((done) => fs.stat(`${at}/f.txt`, done)),
    [['stat', 'f.txt']],
  ],
  ['stat', (at) => fsp.stat(`${at}/f.txt`), [['stat', 'f.txt']]],
  ['lstat', (at) => fs.lstatSync(`${at}/ln`), [['stat', 'ln']]],
  [
    'lstat',
    (at) => fs.lstatSync(`${at}/ln`, { bigint: true, throwIfNoEntry: true }),
    [['stat', 'ln']],
  ],
  [
    'lstat',
    (at) => new Promise((done) => fs.lstat(`${at}/ln`, { bigint: true }, done)),
    [['stat', 'ln']],
  ],
  ['lstat', (at) => fsp.lstat(`${at}/ln`), [['stat', 'ln']]],
  ['statfs', (at) => fs.statfsSync(`${at}/f.txt`), [['presence', 'f.txt']]],
  ['realpath', (at) => fs.realpathSync.native(`${at}/ln`), [['real', 'ln']]],
  ['realpath', (at) => fsp.realpath(`${at}/ln`), [['real', 'ln']]],
  ['readlink', (at) => fs.readlinkSync(`${at}/ln`), [['link', 'ln']]],
  ['readlink', (at) => fsp.readlink(`${at}/ln`), [['link', 'ln']]],
  ['fs.realpathSync', (at) => fs.realpathSync(`${at}/ln`), [['real', 'ln']]],
  [
    'fs.realpathSync',
    (at) => fs.realpathSync(pathToFileURL(`${at}/ln`)),
    [['real', 'ln']],
  ],
  [
    'fs.realpath',
    (at) => new Promise((done) => fs.realpath(`${at}/ln`, done)),
    [['real', 'ln']],
  ],
  ['lstat', (at) => fs.realpathSync(`${at}/ln`), [['presence', 'ln']]],
  ['readlink', (at) => fs.realpathSync(`${at}/ln`), [['link', 'ln']]],
  [
    'legacyMainResolve',
    (at) => nativeImport(pathToFileURL(`${at}/imp.mjs`).href),
    [['presence', 'node_modules/legacy']],
  ],
  [
    'fstat',
    (at) => withFd(`${at}/f.txt`, 'r', (fd) => fs.fstatSync(fd)),
    [['stat', 'f.txt']],
  ],
  [
    'fstat',
    async (at) => {
      const h = await fsp.open(`${at}/f.txt`);
      try {
        await h.stat();
      } finally {
        await h.close();
      }
    },
    [['stat', 'f.txt']],
  ],
  ['fstat', (at) => fs.readFileSync(`${at}/f.txt`), [['presence', 'f.txt']]],
  [
    'getFormatOfExtensionlessFile',
    (at) => nativeImport(pathToFileURL(`${at}/extless`).href),
    [['content', 'extless']],
  ],
  [
    'readFileUtf8',
    (at) => withFd(`${at}/f.txt`, 'r', (fd) => fs.readFileSync(fd, 'utf8')),
    [['content', 'f.txt']],
  ],
  [
    'read',
    (at) =>
      withFd(`${at}/f.txt`, 'r', (fd) => fs.readSync(fd, Buffer.alloc(2))),
    [['content', 'f.txt']],
  ],
  [
    'readBuffers',
    (at) =>
      withFd(`${at}/f.txt`, 'r', (fd) => fs.readvSync(fd, [Buffer.alloc(2)])),
    [['content', 'f.txt']],
  ],
  ['readdir', (at) => fs.readdirSync(`${at}/d`), [['listing', 'd', false]]],
  [
    'readdirRecursive',
    (at) => fs.readdirSync(`${at}/d`, { recursive: true }),
    [['listing', 'd', true]],
  ],
  [
    'open',
    (at) => withFd(`${at}/f.txt`, 'r', () => undefined),
    [['content', 'f.txt']],
  ],
  [
    'open',
    (at) => withFd(`${at}/w.txt`, 'w', () => undefined),
    [['write', 'w.txt']],
  ],
  [
    'openFileHandle',
    async (at) => (await fsp.open(`${at}/f.txt`)).close(),
    [['content', 'f.txt']],
  ],
  ['mkdtemp', (at) => fs.mkdtempSync(`${at}/t-`), [['write', 't-*']]],
  [
    'rename',
    (at) => (
      fs.writeFileSync(`${at}/r1`, ''),
      fs.renameSync(`${at}/r1`, `${at}/r2`)
    ),
    [
      ['write', 'r1'],
      ['write', 'r2'],
    ],
  ],
  [
    'link',
    (at) => fs.linkSync(`${at}/f.txt`, `${at}/hard`),
    [
      ['write', 'f.txt'],
      ['write', 'hard'],
    ],
  ],
  [
    'symlink',
    (at) => fs.symlinkSync(`${at}/f.txt`, `${at}/ln2`),
    [['write', 'ln2']],
  ],
  [
    'rmdir',
    (at) => (fs.mkdirSync(`${at}/rd`), fs.rmdirSync(`${at}/rd`)),
    [['write', 'rd']],
  ],
  [
    'rmSync',
    (at) => (
      fs.mkdirSync(`${at}/rs`),
      fs.rmSync(`${at}/rs`, { recursive: true })
    ),
    [['write', 'rs', true]],
  ],
  ['mkdir', (at) => fs.mkdirSync(`${at}/mk`), [['write', 'mk']]],
  [
    'unlink',
    (at) => (fs.writeFileSync(`${at}/ul`, ''), fs.unlinkSync(`${at}/ul`)),
    [['write', 'ul']],
  ],
  [
    'copyFile',
    (at) => fs.copyFileSync(`${at}/f.txt`, `${at}/c2`),
    [
      ['content', 'f.txt'],
      ['write', 'c2'],
    ],
  ],
  ['chmod', (at) => fs.chmodSync(`${at}/f.txt`, 0o644), [['write', 'f.txt']]],
  [
    'chown',
    (at) => fs.chownSync(`${at}/f.txt`, ...ids()),
    [['write', 'f.txt']],
  ],
  ['lchown', (at) => fs.lchownSync(`${at}/ln`, ...ids()), [['write', 'ln']]],
  ['utimes', (at) => fs.utimesSync(`${at}/f.txt`, 1, 1), [['write', 'f.txt']]],
  ['lutimes', (at) => fs.lutimesSync(`${at}/ln`, 1, 1), [['write', 'ln']]],
  [
    'writeFileUtf8',
    (at) => fs.writeFileSync(`${at}/wu`, 'x'),
    [['write', 'wu']],
  ],
  [
    'writeBuffer',
    (at) => withFd(`${at}/wb`, 'w', (fd) => fs.writeSync(fd, Buffer.from('x'))),
    [['write', 'wb']],
  ],
  [
    'writeBuffers',
    (at) =>
      withFd(`${at}/wv`, 'w', (fd) => fs.writevSync(fd, [Buffer.from('x')])),
    [['write', 'wv']],
  ],
  [
    'writeString',
    (at) => withFd(`${at}/ws`, 'w', (fd) => fs.writeSync(fd, 'x')),
    [['write', 'ws']],
  ],
  [
    'ftruncate',
    (at) => withFd(`${at}/f.txt`, 'r+', (fd) => fs.ftruncateSync(fd, 5)),
    [['write', 'f.txt']],
  ],
  [
    'fchmod',
    (at) => withFd(`${at}/f.txt`, 'r', (fd) => fs.fchmodSync(fd, 0o644)),
    [['write', 'f.txt']],
  ],
  [
    'fchown',
    (at) => withFd(`${at}/f.txt`, 'r', (fd) => fs.fchownSync(fd, ...ids())),
    [['write', 'f.txt']],
  ],
  [
    'futimes',
    (at) => withFd(`${at}/f.txt`, 'r', (fd) => fs.futimesSync(fd, 1, 1)),
    [['write', 'f.txt']],
  ],
  [
    'cpSyncCheckPaths',
    (at) => fs.cpSync(`${at}/d`, `${at}/d2`, { recursive: true }),
    [
      ['presence', 'd'],
      ['presence', 'd2'],
    ],
  ],
  [
    'cpSyncOverrideFile',
    (at) => (
      fs.writeFileSync(`${at}/ov`, 'old'),
      fs.cpSync(`${at}/f.txt`, `${at}/ov`)
    ),
    [
      ['content', 'f.txt'],
      ['write', 'ov'],
    ],
  ],
  [
    'cpSyncCopyDir',
    (at) => fs.cpSync(`${at}/d`, `${at}/d3`, { recursive: true }),
    [
      ['content', 'd', true],
      ['listing', 'd', true],
      ['write', 'd3', true],
    ],
  ],
  [
    'ReadFileJob.run',
    (at) => fsp.readFile(`${at}/f.txt`),
    [['content', 'f.txt']],
  ],
  [
    'ReadFileJob.run',
    (at) => new Promise((done) => fs.readFile(`${at}/f.txt`, done)),
    [['content', 'f.txt']],
  ],
  [
    'WriteFileJob.run',
    (at) => fsp.writeFile(`${at}/wj`, 'x'),
    [['write', 'wj']],
  ],
  [
    'WriteFileJob.run',
    (at) => new Promise((done) => fs.appendFile(`${at}/wa`, 'x', done)),
    [['write', 'wa']],
  ],
  [
    'WriteFileJob.run',
    (at) => fsp.appendFile(`${at}/wp`, 'x'),
    [['write', 'wp']],
  ],
  [
    'CpDirJob',
    (at) => fsp.cp(`${at}/d`, `${at}/d4`, { recursive: true }),
    [
      ['content', 'd', true],
      ['listing', 'd', true],
      ['write', 'd4', true],
    ],
  ],
  [
    'fs.opendirSync',
    (at) => fs.opendirSync(`${at}/d`, { recursive: true }).closeSync(),
    [['listing', 'd', true]],
  ],
  [
    'fs.opendir',
    (at) =>
      new Promise((done) => fs.opendir(`${at}/d`, (_e, d) => d.close(done))),
    [['listing', 'd', false]],
  ],
  [
    'promises.opendir',
    async (at) => (await fsp.opendir(`${at}/d`)).close(),
    [['listing', 'd', false]],
  ],
  [
    'Dir.readSync',
    (at) => {
      const d = fs.opendirSync(`${at}/d`);
      d.readSync();
      d.closeSync();
    },
    [['listing', 'd', false]],
  ],
  [
    'Dir.read',
    async (at) => {
      const d = fs.opendirSync(`${at}/d`, { recursive: true });
      await d.read();
      await d.close();
    },
    [['listing', 'd', true]],
  ],
  [
    'Dir.[Symbol.asyncIterator]',
    async (at) => {
      for await (const _ of fs.opendirSync(`${at}/d`));
    },
    [['listing', 'd', false]],
  ],
  [
    'Dir.entries',
    async (at) => {
      for await (const _ of (
        fs.opendirSync(`${at}/d`) as unknown as {
          entries(): AsyncIterable<unknown>;
        }
      ).entries());
    },
    [['listing', 'd', false]],
  ],
  [
    'fs.openAsBlob',
    (at) => fs.openAsBlob(`${at}/f.txt`),
    [['content', 'f.txt']],
  ],
  [
    'fs.openAsBlobSync',
    (at) =>
      (fs as unknown as { openAsBlobSync(p: string): unknown }).openAsBlobSync(
        `${at}/f.txt`,
      ),
    [['content', 'f.txt']],
  ],
];

const hit = (
  events: readonly ReadEvent[],
  at: string,
  via: string,
  [kind, rel, rec]: readonly [ReadKind, string, boolean?],
) => {
  const full = rel === '' ? at : `${at}/${rel}`;
  return events.some(
    (e) =>
      e.via === via &&
      e.kind === kind &&
      (rel.endsWith('*')
        ? e.path.startsWith(full.slice(0, -1))
        : e.path === full) &&
      (rec === undefined || e.recursive === rec),
  );
};

describe('the classification table', () => {
  it('knows every function of this node binding', () => {
    expect(unknownMembers()).toEqual([]);
  });

  it('wraps every function of the binding but the ones that see no path', () => {
    const b = binding()!;
    const fns = () =>
      Object.getOwnPropertyNames(b).filter(
        (k) => typeof b[k] === 'function' && !/^[A-Z]/.test(k),
      );
    const before = new Map(fns().map((k) => [k, b[k]]));
    install(() => undefined);
    const same = fns().filter((k) => b[k] === before.get(k));
    uninstall();
    expect(same.sort()).toEqual(
      Object.keys(NOT_READS)
        .filter((k) => !/^[A-Z]/.test(k))
        .sort(),
    );
  });

  it.each(ROWS.map((r, i) => [`${r[0]} #${i}`, r] as const))(
    '%s gives its events',
    async (_name, [via, run, want]) => {
      const at = fresh();
      layout(at);
      const events = await seen(() => run(at));
      const missing = want.filter((w) => !hit(events, at, via, w));
      expect(missing).toEqual([]);
    },
  );

  it('every wrapped member of the table is reached by a row', () => {
    const rowed = new Set(ROWS.map((r) => r[0]));
    const b = binding()!;
    const wrapped = [
      ...Object.keys(BINDING).filter(
        (k) => k !== 'close' && typeof b[k] === 'function',
      ),
      'ReadFileJob.run',
      'WriteFileJob.run',
      'CpDirJob',
    ];
    expect(wrapped.filter((k) => !rowed.has(k))).toEqual([]);
  });

  it.each([
    ['realpathSync', (at: string) => fs.realpathSync(`${at}/ln`)],
    [
      'realpath callback',
      (at: string) => new Promise((done) => fs.realpath(`${at}/ln`, done)),
    ],
    [
      'require.resolve',
      (at: string) => createRequire(`${at}/r.cjs`).resolve(`${at}/ln`),
    ],
    [
      'import through a link',
      (at: string) => nativeImport(pathToFileURL(`${at}/imp.mjs`).href),
    ],
    ['readFileSync buffer', (at: string) => fs.readFileSync(`${at}/f.txt`)],
  ] as const)(
    "%s: node's own stat calls on the way stay presence reads",
    async (_name, run) => {
      const at = fresh();
      layout(at);
      const events = await seen(() => run(at));
      expect(events.filter((e) => e.kind === 'stat')).toEqual([]);
      expect(events.some((e) => e.kind === 'presence')).toBe(true);
    },
  );

  it('tells the walk apart under a stack shape of its own, and gives that shape back', async () => {
    const at = fresh();
    layout(at);
    const E = Error as ErrorConstructor & { prepareStackTrace?: unknown };
    const shape = () => 'shaped';
    const was = E.prepareStackTrace;
    const limit = E.stackTraceLimit;
    E.prepareStackTrace = shape;
    E.stackTraceLimit = 1;
    try {
      const events = await seen(() => {
        fs.realpathSync(`${at}/ln`);
        fs.statSync(`${at}/f.txt`);
      });
      expect(
        events
          .filter((e) => e.kind === 'stat')
          .map((e) => [e.via, e.path.slice(at.length + 1)]),
      ).toEqual([['stat', 'f.txt']]);
      expect(E.prepareStackTrace).toBe(shape);
      expect(E.stackTraceLimit).toBe(1);
      expect(new Error().stack).toBe('shaped');
    } finally {
      E.prepareStackTrace = was;
      E.stackTraceLimit = limit;
    }
  });

  it('close forgets a descriptor: a write through the closed number names no path', async () => {
    const at = fresh();
    layout(at);
    let closed = -1;
    let threw: unknown;
    const events = await seen(() => {
      withFd(`${at}/f.txt`, 'r+', (fd) => void (closed = fd));
      try {
        fs.writeSync(closed, 'x');
      } catch (e) {
        threw = (e as { code?: unknown }).code;
      }
    });
    expect(threw).toBe('EBADF');
    expect(events.filter((e) => e.via === 'writeString')).toEqual([]);
  });

  it('a read through a descriptor opened in an earlier window names the path it was opened with', async () => {
    const at = fresh();
    layout(at);
    let win = 'a';
    const out: [string, ReadEvent][] = [];
    install((e) => void out.push([win, e]));
    const h = await fsp.open(`${at}/f.txt`);
    const fd = fs.openSync(`${at}/f.txt`, 'r');
    win = 'b';
    await h.read(Buffer.alloc(2), 0, 2, 0);
    fs.readSync(fd, Buffer.alloc(2));
    await h.close();
    fs.closeSync(fd);
    uninstall();
    const inB = out
      .filter(([w, e]) => w === 'b' && e.via === 'read')
      .map(([, e]) => [e.kind, e.path]);
    expect(inB).toEqual([
      ['content', `${at}/f.txt`],
      ['content', `${at}/f.txt`],
    ]);
  });

  it('a descriptor opened before the install is unknown: a read through it alone is not seen', async () => {
    const at = fresh();
    layout(at);
    const fd = fs.openSync(`${at}/f.txt`, 'r');
    const events = await seen(() => fs.readSync(fd, Buffer.alloc(2)));
    fs.closeSync(fd);
    expect(events).toEqual([]);
  });
});

describe('calls alibi cannot see into', () => {
  const plant = (name: string, value: unknown) => {
    Object.defineProperty(binding()!, name, {
      value,
      configurable: true,
      writable: true,
    });
    return () => void delete binding()![name];
  };

  it('a function of the binding the table does not know is an unseen call, and is called through', async () => {
    const calls: unknown[][] = [];
    const remove = plant('readEverything', (...a: unknown[]) => {
      calls.push(a);
      return 7;
    });
    try {
      let r: unknown;
      const events = await seen(() => {
        r = (binding()!['readEverything'] as (p: string) => unknown)('/x');
      });
      expect(events).toEqual([
        { kind: 'unseen', path: '', recursive: false, via: 'readEverything' },
      ]);
      expect(r).toBe(7);
      expect(calls).toEqual([['/x']]);
    } finally {
      remove();
    }
  });

  it('a method of a class of the binding the table does not know is an unseen call', async () => {
    class ReadAllJob {
      run() {
        return 'ran';
      }
    }
    const remove = plant('ReadAllJob', ReadAllJob);
    try {
      let r: unknown;
      const events = await seen(() => {
        const Job = binding()!['ReadAllJob'] as typeof ReadAllJob;
        r = new Job().run();
      });
      expect(events.map((e) => [e.kind, e.via])).toEqual([
        ['unseen', 'ReadAllJob.run'],
      ]);
      expect(r).toBe('ran');
    } finally {
      remove();
    }
  });

  it('a job with no path of its own and no public call around it is unseen', async () => {
    const at = fresh();
    layout(at);
    const events: ReadEvent[] = [];
    install((e) => void events.push(e), ['fs.readFile']);
    await new Promise((done) => fs.readFile(`${at}/f.txt`, done));
    await settle();
    uninstall();
    expect(events.filter((e) => e.via === 'ReadFileJob.run')).toEqual([
      { kind: 'unseen', path: '', recursive: false, via: 'ReadFileJob.run' },
    ]);
  });

  it('a public call that throws before its job runs leaves no path behind for the next job', async () => {
    const at = fresh();
    layout(at);
    const events: ReadEvent[] = [];
    install((e) => void events.push(e), ['promises.readFile']);
    expect(() =>
      fs.readFile(`${at}/f.txt`, 'not a callback' as never),
    ).toThrow();
    await fsp.readFile(`${at}/f.txt`);
    uninstall();
    expect(events.filter((e) => e.via === 'ReadFileJob.run')).toEqual([
      { kind: 'unseen', path: '', recursive: false, via: 'ReadFileJob.run' },
    ]);
  });
});

describe('the self-test', () => {
  it('is green on this node', async () => {
    expect(await selfTest(scratch('self'))).toEqual({
      missed: [],
      coarse: [],
      unknown: [],
    });
    expect(installed()).toBe(false);
  });

  const families: readonly (readonly [leave: string[], named: string[]])[] = [
    [['readFileUtf8'], ['readFileSync utf8', 'require json', 'require cjs']],
    [
      ['open'],
      [
        'readFileSync buffer',
        'createReadStream',
        'openSync + readSync',
        'fstatSync',
        'import mjs',
        'createWriteStream',
      ],
    ],
    [['ReadFileJob.run'], ['readFile callback', 'promises.readFile']],
    [
      ['openFileHandle'],
      [
        'FileHandle.read',
        'FileHandle.readFile',
        'FileHandle.createReadStream',
        'FileHandle.stat',
      ],
    ],
    [['fs.openAsBlob'], ['openAsBlob']],
    [
      ['readdir'],
      ['readdirSync', 'readdir callback', 'promises.readdir', 'globSync'],
    ],
    [['readdirRecursive'], ['readdirSync recursive']],
    [['fs.opendirSync'], ['opendirSync']],
    [['promises.opendir', 'Dir.[Symbol.asyncIterator]'], ['promises.opendir']],
    [['existsSync'], ['existsSync']],
    [
      ['stat'],
      [
        'statSync',
        'statSync bigint',
        'statSync not throwing',
        'stat callback',
        'promises.stat',
      ],
    ],
    [['fstat'], ['fstatSync', 'FileHandle.stat']],
    [['access'], ['accessSync']],
    [['lstat'], ['lstatSync', 'lstatSync bigint', 'lstat callback']],
    [['readlink'], ['realpathSync', 'readlinkSync', 'promises.readlink']],
    [['realpath'], ['realpathSync.native', 'promises.realpath']],
    [['fs.realpathSync'], ['realpathSync']],
    [['fs.realpath'], ['realpath callback']],
    [['cpSyncCopyDir'], ['cpSync']],
    [['writeFileUtf8'], ['writeFileSync', 'appendFileSync']],
    [['WriteFileJob.run'], ['promises.writeFile']],
    [['rename'], ['renameSync']],
    [['unlink'], ['unlinkSync']],
    [['mkdir'], ['mkdirSync']],
    [['rmSync'], ['rmSync']],
    [['copyFile'], ['copyFileSync']],
  ];

  it.each(families)(
    'fails with %j left out, and names %j',
    async (leave, named) => {
      expect((await selfTest(scratch('self'), leave)).missed).toEqual(named);
    },
  );

  it('names a public call it sees only as a job with no path as coarse, not as missed', async () => {
    const got = await selfTest(scratch('self'), [
      'fs.readFile',
      'promises.readFile',
      'promises.writeFile',
    ]);
    expect(got).toEqual({
      missed: [],
      coarse: ['readFile callback', 'promises.readFile', 'promises.writeFile'],
      unknown: [],
    });
  });

  it('names a function of the binding the table does not know, and still passes', async () => {
    const b = binding()!;
    Object.defineProperty(b, 'readEverything', {
      value: () => undefined,
      configurable: true,
      writable: true,
    });
    try {
      expect(await selfTest(scratch('self'))).toEqual({
        missed: [],
        coarse: [],
        unknown: ['readEverything'],
      });
    } finally {
      delete b['readEverything'];
    }
  });

  it('refuses to run under an installed wrap', async () => {
    install(() => undefined);
    await expect(selfTest(scratch('self'))).rejects.toThrow(
      'before the wrap is installed',
    );
  });
});

type Seen = { ok: unknown } | { err: Record<string, unknown> };

const shape = (e: unknown): Record<string, unknown> => {
  const x = e as Record<string, unknown> & Error;
  return {
    ctor: x?.constructor?.name,
    message: x?.message,
    code: x?.['code'],
    errno: x?.['errno'],
    syscall: x?.['syscall'],
    path: x?.['path'],
    first: typeof x?.stack === 'string' ? x.stack.split('\n')[0] : undefined,
  };
};

async function outcome(run: () => unknown): Promise<Seen> {
  try {
    return { ok: await run() };
  } catch (e) {
    return { err: shape(e) };
  }
}

const streamOutcome = (s: fs.ReadStream) =>
  new Promise((done, fail) => {
    const chunks: Buffer[] = [];
    s.on('data', (c) => chunks.push(c as Buffer));
    s.on('error', fail);
    s.on('end', () => done(Buffer.concat(chunks).toString()));
  });

describe('transparency: results and errors are the same with and without the wrap', () => {
  const at = fresh();
  layout(at);
  const locked = `${at}/locked.txt`;
  const lockedDir = `${at}/locked`;
  fs.writeFileSync(locked, 'secret');
  fs.mkdirSync(lockedDir);
  fs.chmodSync(locked, 0o000);
  fs.chmodSync(lockedDir, 0o000);
  const asRoot = process.getuid?.() === 0;
  const missing = `${at}/missing.txt`;
  const cases: readonly (readonly [string, () => unknown])[] = [
    [
      'readFileSync utf8 of a file',
      () => fs.readFileSync(`${at}/f.txt`, 'utf8'),
    ],
    [
      'readdirSync of a folder',
      () => fs.readdirSync(`${at}/d`, { recursive: true }),
    ],
    ['existsSync of a missing file', () => fs.existsSync(missing)],
    [
      'statSync of a missing file without throwing',
      () => fs.statSync(missing, { throwIfNoEntry: false }),
    ],
    [
      'readFileSync utf8 of a missing file',
      () => fs.readFileSync(missing, 'utf8'),
    ],
    ['readFileSync of a missing file', () => fs.readFileSync(missing)],
    [
      'readFile callback of a missing file',
      () =>
        new Promise((done, fail) =>
          fs.readFile(missing, (e, d) => (e ? fail(e) : done(d))),
        ),
    ],
    ['promises.readFile of a missing file', () => fsp.readFile(missing)],
    ['statSync of a missing file', () => fs.statSync(missing)],
    ['promises.stat of a missing file', () => fsp.stat(missing)],
    ['openSync of a missing file', () => fs.openSync(missing, 'r')],
    ['promises.open of a missing file', () => fsp.open(missing)],
    ['readdirSync of a missing folder', () => fs.readdirSync(missing)],
    ['opendirSync of a missing folder', () => fs.opendirSync(missing)],
    ['openAsBlob of a missing file', () => fs.openAsBlob(missing)],
    [
      'createReadStream of a missing file',
      () => streamOutcome(fs.createReadStream(missing)),
    ],
    ['readFileSync utf8 of a folder', () => fs.readFileSync(`${at}/d`, 'utf8')],
    ['readFileSync of a folder', () => fs.readFileSync(`${at}/d`)],
    ['promises.readFile of a folder', () => fsp.readFile(`${at}/d`)],
    [
      'readFile callback of a folder',
      () =>
        new Promise((done, fail) =>
          fs.readFile(`${at}/d`, (e, d) => (e ? fail(e) : done(d))),
        ),
    ],
    [
      'createReadStream of a folder',
      () => streamOutcome(fs.createReadStream(`${at}/d`)),
    ],
    ['readFileSync of a locked file', () => fs.readFileSync(locked, 'utf8')],
    ['promises.readFile of a locked file', () => fsp.readFile(locked)],
    ['readdirSync of a locked folder', () => fs.readdirSync(lockedDir)],
    ['readFileSync of a bad descriptor', () => fs.readFileSync(987654, 'utf8')],
    [
      'readFileSync of an object',
      () => fs.readFileSync({} as unknown as string),
    ],
    ['openSync with bad flags', () => fs.openSync(`${at}/f.txt`, 'zz')],
    [
      'readSync of a closed descriptor',
      () => fs.readSync(987654, Buffer.alloc(1)),
    ],
    ['opendirSync of a number', () => fs.opendirSync(42 as unknown as string)],
    ['mkdirSync of an existing folder', () => fs.mkdirSync(`${at}/d`)],
    [
      'renameSync of a missing file',
      () => fs.renameSync(missing, `${at}/nowhere`),
    ],
  ];

  it.each(cases)('%s', async (name, run) => {
    if (asRoot && name.includes('locked')) return;
    const plain = await outcome(run);
    install(() => undefined);
    const wrapped = await outcome(run);
    uninstall();
    expect(wrapped).toEqual(plain);
  });

  it('a locked file is a permission error here', async () => {
    if (asRoot) return;
    expect(await outcome(() => fs.readFileSync(locked))).toMatchObject({
      err: { code: 'EACCES' },
    });
  });

  it('a value thrown inside a wrapped call is the very object the caller catches', () => {
    const thrown = new Error('mine');
    const bad = {
      get href(): string {
        throw thrown;
      },
    };
    install(() => undefined);
    let caught: unknown;
    try {
      void fs.openAsBlob(bad as unknown as string);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBe(thrown);
  });

  afterAll(() => {
    fs.chmodSync(locked, 0o644);
    fs.chmodSync(lockedDir, 0o755);
  });
});

type Place = readonly [owner: object, key: PropertyKey];

function places(): Place[] {
  const b = binding()!;
  const proto = (name: string) => (b[name] as { prototype: object }).prototype;
  return [
    ...Object.keys(BINDING)
      .filter((k) => typeof b[k] === 'function')
      .map((k): Place => [b, k]),
    [proto('ReadFileJob'), 'run'],
    [proto('WriteFileJob'), 'run'],
    [proto('FileHandle'), 'close'],
    [b, 'CpDirJob'],
    [fs, 'opendir'],
    [fs, 'opendirSync'],
    [fs.promises, 'opendir'],
    [fs, 'openAsBlob'],
    [fs, 'openAsBlobSync'],
    [fs, 'readFile'],
    [fs, 'writeFile'],
    [fs, 'appendFile'],
    [fs.promises, 'readFile'],
    [fs.promises, 'writeFile'],
    [fs.promises, 'appendFile'],
    [fs.Dir.prototype, 'read'],
    [fs.Dir.prototype, 'readSync'],
    [fs.Dir.prototype, 'entries'],
    [fs.Dir.prototype, Symbol.asyncIterator],
  ];
}

const look = ([owner, key]: Place) => {
  const d = Object.getOwnPropertyDescriptor(owner, key)!;
  const f = d.value as { name: string; length: number; prototype?: unknown };
  return {
    value: d.value as unknown,
    flags: [d.writable, d.enumerable, d.configurable],
    name: f.name,
    length: f.length,
    prototype: f.prototype,
  };
};

describe('install and uninstall', () => {
  it('wraps every place with its descriptor flags, name, length and prototype, and puts back the very same functions', () => {
    const all = places();
    const before = all.map(look);
    install(() => undefined);
    const during = all.map(look);
    uninstall();
    const after = all.map(look);
    for (let i = 0; i < all.length; i++) {
      const [b, d, a] = [before[i]!, during[i]!, after[i]!];
      expect({ ...d, value: undefined }).toEqual({ ...b, value: undefined });
      expect(d.value).not.toBe(b.value);
      expect(a.value).toBe(b.value);
    }
  });

  it('a second install keeps the wrap and swaps the sink', () => {
    const at = fresh();
    layout(at);
    const first: ReadEvent[] = [];
    const second: ReadEvent[] = [];
    install((e) => void first.push(e));
    const wrapped = binding()!['readFileUtf8'];
    install((e) => void second.push(e));
    expect(binding()!['readFileUtf8']).toBe(wrapped);
    fs.readFileSync(`${at}/f.txt`, 'utf8');
    uninstall();
    expect(first).toEqual([]);
    expect(second.map((e) => e.via)).toEqual(['readFileUtf8']);
    expect(installed()).toBe(false);
  });

  it('a wrapped function kept after uninstall passes through and tells no one', () => {
    const at = fresh();
    layout(at);
    const out: ReadEvent[] = [];
    install((e) => void out.push(e));
    const kept = fs.opendirSync;
    uninstall();
    kept(`${at}/d`).closeSync();
    expect(out).toEqual([]);
  });

  it('a sink that throws loses its event, not the call', () => {
    const at = fresh();
    layout(at);
    install(() => {
      throw new Error('sink');
    });
    expect(fs.readFileSync(`${at}/f.txt`, 'utf8')).toBe('hello');
    expect(dropped()).toBe(1);
  });

  it('a sink that reads the disk is not told about its own reads', () => {
    const at = fresh();
    layout(at);
    const out: string[] = [];
    install((e) => {
      out.push(e.path);
      fs.readFileSync(`${at}/j.json`, 'utf8');
    });
    fs.existsSync(`${at}/f.txt`);
    expect(out).toEqual([`${at}/f.txt`]);
  });

  it('the events carry absolute paths, a relative call resolved against the working folder', () => {
    const out: string[] = [];
    install((e) => void out.push(e.path));
    fs.existsSync('package.json');
    expect(out).toEqual([join(process.cwd(), 'package.json')]);
  });
});

describe('inside', () => {
  it.each([
    ['/a/b', '/a/b/c.txt', true],
    ['/a/b', '/a/b', true],
    ['/a/b/', '/a/b/c/d', true],
    ['/a/b', '/a/bc/d', false],
    ['/a/b', '/a/x', false],
    ['/a/b', '/a/b/node_modules/p/i.js', false],
    ['/a/b', '/a/b/src/node_modules/p/i.js', false],
    ['/a/node_modules/b', '/a/node_modules/b/src/x.ts', true],
    ['/a/b', '/a/b/../c', false],
    ['/a/b', '/a/b/not_node_modules/x', true],
  ] as const)('%s holds %s: %s', (root, path, want) => {
    expect(inside(root, path)).toBe(want);
  });
});

const RUNNER = (reads: string) => String.raw`
import { TestRunner } from 'vitest';
import { fileURLToPath } from 'node:url';
import { early } from 'earlycjs';
import { install, inside } from ${JSON.stringify(reads)};
globalThis.__early = early;
const root = fileURLToPath(new URL('.', import.meta.url)).replace(/\/$/, '');
export default class ReadsRunner extends TestRunner {
  constructor(config) {
    super(config);
    this.win = 'collect';
    this.byWin = new Map();
    install((e) => {
      if (!inside(root, e.path)) return;
      const list = this.byWin.get(this.win) ?? [];
      list.push([e.kind, e.path.slice(root.length + 1), e.via]);
      this.byWin.set(this.win, list);
    });
  }
  onCollectStart(file) { super.onCollectStart(file); this.win = 'collect'; }
  async onBeforeRunTask(test) { await super.onBeforeRunTask(test); this.win = test.name; }
  onAfterRunTask(test) { super.onAfterRunTask(test); test.meta.reads = this.byWin.get(test.name) ?? []; this.win = 'file'; }
  async onAfterRunSuite(suite) {
    await super.onAfterRunSuite(suite);
    if (suite === suite.file) suite.meta.reads = this.byWin.get('collect') ?? [];
  }
}
`;

const PROBE = String.raw`
import { readFileSync } from 'node:fs';
import fsDefault from 'node:fs';
import * as ns from 'node:fs';
import { createRequire } from 'node:module';
import { open } from 'node:fs/promises';
import { test, expect } from 'vitest';
const d = (n: string) => new URL('./data/' + n + '.txt', import.meta.url).pathname;
test('named', () => void readFileSync(d('named'), 'utf8'));
test('default', () => void fsDefault.readFileSync(d('default')));
test('namespace', () => void ns.readFileSync(d('namespace')));
test('require', () => void createRequire(import.meta.url)('node:fs').readFileSync(d('require')));
test('early', () => void (globalThis as any).__early(d('early')));
test('stream', () => new Promise((r) => fsDefault.createReadStream(d('stream')).on('data', () => {}).on('end', r)));
test('handle', async () => { const h = await open(d('handle')); await h.readFile(); await h.close(); });
test('filesnap', async () => { await expect('x').toMatchFileSnapshot('./__file_snaps__/x.txt'); });
test('snap', () => { expect('x').toMatchSnapshot(); });
test('statted', async () => { readFileSync(d('named')).length; fsDefault.statSync(d('statted')); await ns.promises.stat(d('statted')); fsDefault.realpathSync(d('walked')); });
`;

const READERS = [
  'named',
  'default',
  'namespace',
  'require',
  'early',
  'stream',
  'handle',
] as const;

/** A project of its own: a real `node_modules` folder of links to the worktree's entries. */
function poolProject(): string {
  const root = scratch('pools');
  const nm = join(root, 'node_modules');
  fs.mkdirSync(join(nm, 'earlycjs'), { recursive: true });
  for (const name of fs.readdirSync(join(WORKTREE, 'node_modules')))
    if (name === '.pnpm' || !name.startsWith('.'))
      fs.symlinkSync(join(WORKTREE, 'node_modules', name), join(nm, name));
  fs.writeFileSync(
    join(nm, 'earlycjs', 'package.json'),
    '{"name":"earlycjs","version":"1.0.0","main":"index.cjs"}',
  );
  fs.writeFileSync(
    join(nm, 'earlycjs', 'index.cjs'),
    "const { readFileSync } = require('fs');\nexports.early = (p) => readFileSync(p, 'utf8');\n",
  );
  fs.writeFileSync(join(root, 'package.json'), '{ "type": "module" }');
  fs.mkdirSync(join(root, 'data'));
  for (const n of READERS) fs.writeFileSync(join(root, 'data', `${n}.txt`), n);
  for (const n of ['statted', 'walked'])
    fs.writeFileSync(join(root, 'data', `${n}.txt`), n);
  fs.writeFileSync(join(root, 'runner.mjs'), RUNNER(READS));
  fs.writeFileSync(join(root, 'probe.spec.ts'), PROBE);
  return root;
}

type Hits = [kind: ReadKind, path: string, via: string][];
type PoolOut = {
  file: Hits;
  tests: Map<string, { state: string; reads: Hits }>;
  errors: number;
};

async function poolRun(root: string, pool: string): Promise<PoolOut> {
  const { createVitest } = await import('vitest/node');
  const exitCode = process.exitCode;
  const v = await createVitest(
    {
      root,
      config: false,
      reporters: [],
      watch: false,
      include: ['probe.spec.ts'],
      runner: join(root, 'runner.mjs'),
      pool,
      fsModuleCache: false,
    },
    { cacheDir: join(root, `.cache-${pool}`), logLevel: 'silent' },
  );
  try {
    const r = await v.runTestSpecifications(
      await v.globTestSpecifications(),
      true,
    );
    const m = r.testModules[0]!;
    const tests = new Map<string, { state: string; reads: Hits }>();
    for (const t of m.children.allTests())
      tests.set(t.name, {
        state: t.result().state,
        reads: (t.meta() as { reads?: Hits }).reads ?? [],
      });
    return {
      file: (m.meta() as { reads?: Hits }).reads ?? [],
      tests,
      errors: r.unhandledErrors.length,
    };
  } finally {
    await v.close();
    process.exitCode = exitCode;
  }
}

const has = (hits: Hits, kind: ReadKind, path: string) =>
  hits.some(([k, p]) => k === kind && p === path);

describe('under vitest, installed from a custom runner constructor', () => {
  let root = '';
  let created: PoolOut | undefined;

  beforeAll(async () => {
    root = poolProject();
    created = await poolRun(root, 'forks');
  }, 120_000);

  it('the run that creates the snapshots leaves the .snap file, and its file snapshot is checked in its test', () => {
    expect(created!.errors).toBe(0);
    expect(
      fs.existsSync(join(root, '__snapshots__', 'probe.spec.ts.snap')),
    ).toBe(true);
    expect(
      has(
        created!.tests.get('filesnap')!.reads,
        'presence',
        '__file_snaps__/x.txt',
      ),
    ).toBe(true);
  });

  it.each(['forks', 'threads', 'vmForks', 'vmThreads'])(
    '%s: every read arrives in the window of its test, the .snap before the first test',
    async (pool) => {
      const out = await poolRun(root, pool);
      expect(out.errors).toBe(0);
      expect([...out.tests.values()].map((t) => t.state)).toEqual(
        Array(10).fill('passed'),
      );
      for (const name of READERS) {
        const reads = out.tests.get(name)!.reads;
        expect([name, has(reads, 'content', `data/${name}.txt`)]).toEqual([
          name,
          true,
        ]);
        const others = reads.filter(
          ([, p]) => p.startsWith('data/') && p !== `data/${name}.txt`,
        );
        expect([name, others]).toEqual([name, []]);
      }
      expect(
        has(
          out.tests.get('filesnap')!.reads,
          'content',
          '__file_snaps__/x.txt',
        ),
      ).toBe(true);
      expect(has(out.file, 'content', '__snapshots__/probe.spec.ts.snap')).toBe(
        true,
      );
      expect(out.tests.get('snap')!.reads).toEqual([]);
      const statted = out.tests.get('statted')!.reads;
      expect(
        statted.filter(([k]) => k === 'stat').map(([, p, via]) => [p, via]),
      ).toEqual([
        ['data/statted.txt', 'stat'],
        ['data/statted.txt', 'stat'],
      ]);
      expect(has(statted, 'presence', 'data/walked.txt')).toBe(true);
      expect(has(statted, 'content', 'data/named.txt')).toBe(true);
    },
    120_000,
  );
});
