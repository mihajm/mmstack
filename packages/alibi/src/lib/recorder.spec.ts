import { AsyncResource } from 'node:async_hooks';
import { EventEmitter } from 'node:events';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runInThisContext } from 'node:vm';
import {
  FS_KINDS,
  Recorder,
  counted,
  outsideRoot,
  type Host,
  type TestWindow,
} from './recorder';

function setup() {
  const host: Host = {};
  const r = Recorder.install(host);
  r.startFile();
  const h = (key: string) => host.__alibi_h!(key);
  const a = (key: string, bits: number) => host.__alibi_a!(key, bits);
  const d = <T>(importer: () => Promise<T>, key: string, specifier?: string) =>
    host.__alibi_d!(key, specifier)(importer());
  return { host, r, h, a, d };
}

const tick = () => new Promise((done) => setTimeout(done, 0));

function plain(value: unknown): boolean {
  if (typeof value === 'string' || typeof value === 'number') return true;
  if (Array.isArray(value)) return value.every(plain);
  if (typeof value === 'object' && value !== null)
    return (
      Object.getPrototypeOf(value) === Object.prototype &&
      Object.values(value).every(plain)
    );
  return false;
}

describe('where a hit goes', () => {
  it('goes to the file when no window is open', () => {
    const { r, h } = setup();
    h('a.ts:1');
    r.openTest('t');
    expect(r.closeTest('t', false)?.fns).toEqual([]);
    expect(r.fileOut().file.fns).toEqual(['a.ts:1']);
  });

  it('goes to the one open test and not to the file', () => {
    const { r, h } = setup();
    r.openTest('t');
    h('a.ts:1');
    expect(r.closeTest('t', false)?.fns).toEqual(['a.ts:1']);
    expect(r.fileOut().file.fns).toEqual([]);
  });

  it('goes to both tests while two windows are open, and the overlap is noted', () => {
    const { r, h } = setup();
    r.openTest('t1');
    r.openTest('t2');
    h('a.ts:1');
    const w1 = r.closeTest('t1', false);
    h('a.ts:2');
    const w2 = r.closeTest('t2', false);
    expect(w1?.fns).toEqual(['a.ts:1']);
    expect(w2?.fns).toEqual(['a.ts:1', 'a.ts:2']);
    expect(r.fileOut().overlaps).toEqual([['t1', 't2']]);
  });

  it('notes no overlap for windows opened one after the other', () => {
    const { r } = setup();
    r.openTest('t1');
    r.closeTest('t1', false);
    r.openTest('t2');
    r.closeTest('t2', false);
    expect(r.fileOut().overlaps).toEqual([]);
  });

  it('goes to the file while a dynamic import loads, even inside a test window', async () => {
    const { r, h, d } = setup();
    r.openTest('t');
    let done: (v: string) => void = () => {};
    const p = d(() => new Promise<string>((ok) => (done = ok)), 'a.ts:9');
    h('lib.ts:1');
    done('loaded');
    expect(await p).toBe('loaded');
    await tick();
    h('a.ts:20');
    const w = r.closeTest('t', false);
    expect(w?.fns).toEqual(['a.ts:20']);
    expect(w?.dyn).toEqual(['a.ts:9']);
    expect(r.fileOut().file).toEqual({ fns: ['lib.ts:1'], dyn: [] });
  });

  it('closes the load window when the import fails, and hands the rejection on', async () => {
    const { r, h, d } = setup();
    r.openTest('t');
    const error = new RangeError('load failed');
    const p = d(() => Promise.reject(error), 'a.ts:9');
    await expect(p).rejects.toBe(error);
    await tick();
    h('a.ts:20');
    expect(r.closeTest('t', false)?.fns).toEqual(['a.ts:20']);
  });

  it('opens no load window when the specifier throws before the import is made', () => {
    const { r, h, d } = setup();
    r.openTest('t');
    expect(() =>
      d(() => {
        throw new TypeError('bad specifier');
      }, 'a.ts:9'),
    ).toThrow('bad specifier');
    h('a.ts:20');
    expect(r.closeTest('t', false)?.fns).toEqual(['a.ts:20']);
  });

  it('notes a dynamic import called outside every test for the file', () => {
    const { r, d } = setup();
    void d(() => Promise.resolve(1), 'a.ts:9');
    expect(r.fileOut().file.dyn).toEqual(['a.ts:9']);
  });
});

describe('accesses', () => {
  const one = (bits: number[]): TestWindow['access'] => {
    const { r, a } = setup();
    r.openTest('t');
    for (const b of bits) a('decl:a.ts#x', b);
    return r.closeTest('t', false)?.access ?? [];
  };

  it('keeps the first kind of access per window', () => {
    expect(one([1])).toEqual([['decl:a.ts#x', 1, 0]]);
    expect(one([2])).toEqual([['decl:a.ts#x', 0, 1]]);
    expect(one([4])).toEqual([['decl:a.ts#x', 1, 1]]);
    expect(one([1, 2])).toEqual([['decl:a.ts#x', 1, 1]]);
    expect(one([2, 1])).toEqual([['decl:a.ts#x', 0, 1]]);
    expect(one([1, 1])).toEqual([['decl:a.ts#x', 1, 0]]);
  });

  it('counts a read before a write of the same mark', () => {
    expect(one([3])).toEqual([['decl:a.ts#x', 1, 1]]);
    expect(one([6])).toEqual([['decl:a.ts#x', 0, 1]]);
  });

  it('keeps the first kind per window, not per file', () => {
    const { r, a } = setup();
    r.openTest('t1');
    a('decl:a.ts#x', 1);
    r.openTest('t2');
    a('decl:a.ts#x', 2);
    expect(r.closeTest('t1', false)?.access).toEqual([['decl:a.ts#x', 1, 1]]);
    expect(r.closeTest('t2', false)?.access).toEqual([['decl:a.ts#x', 0, 1]]);
  });

  it('sets stray for an access outside every window after collection, not before', () => {
    const before = setup();
    before.a('decl:a.ts#x', 2);
    expect(before.r.fileOut().stray).toBe(0);
    const after = setup();
    after.r.collected();
    after.a('decl:a.ts#x', 1);
    expect(after.r.fileOut().stray).toBe(1);
  });

  it('collects the accesses of a hook phase in that phase, its hits in the file', () => {
    const { r, a, h } = setup();
    r.collected();
    r.hookStart('outer', 'before');
    a('decl:a.ts#x', 2);
    h('a.ts:5');
    r.hookEnd();
    r.hookStart('outer', 'after');
    a('decl:a.ts#x', 1);
    r.hookEnd();
    r.hookStart('outer', 'after');
    a('decl:a.ts#y', 4);
    r.hookEnd();
    const out = r.fileOut();
    expect(out.stray).toBe(0);
    expect(out.file.fns).toEqual(['a.ts:5']);
    expect(out.hooks).toEqual([
      ['outer', 'before', [['decl:a.ts#x', 0, 1]]],
      [
        'outer',
        'after',
        [
          ['decl:a.ts#x', 1, 0],
          ['decl:a.ts#y', 1, 1],
        ],
      ],
    ]);
  });

  it('gives an access during a hook phase to an open test window first', () => {
    const { r, a } = setup();
    r.collected();
    r.openTest('t');
    r.hookStart('', 'before');
    a('decl:a.ts#x', 1);
    r.hookEnd();
    expect(r.closeTest('t', false)?.access).toEqual([['decl:a.ts#x', 1, 0]]);
    expect(r.fileOut().hooks).toEqual([['', 'before', []]]);
  });
});

describe('the file and what is handed out', () => {
  it('marks a window that timed out', () => {
    const { r } = setup();
    r.openTest('t');
    expect(r.closeTest('t', true)?.timedOut).toBe(1);
    expect(r.closeTest('t', true)).toBeUndefined();
  });

  it('starts each file fresh and counts the spec files loaded before', () => {
    const { r, h } = setup();
    h('a.ts:1');
    expect(r.fileOut().modulesBefore).toBe(0);
    r.startFile();
    expect(r.fileOut()).toMatchObject({ file: { fns: [] }, modulesBefore: 1 });
  });

  it('puts its calls and its state where no walk of the host finds them', () => {
    const host: Host = { own: 1 } as Host;
    Recorder.install(host);
    Recorder.install(host, false);
    const keys: string[] = [];
    for (const k in host) keys.push(k);
    expect(Object.keys(host)).toEqual(['own']);
    expect(keys).toEqual(['own']);
    expect({ ...host }).toEqual({ own: 1 });
    expect(JSON.stringify(host)).toBe('{"own":1}');
    expect(Object.getOwnPropertyNames(host).sort()).toEqual([
      '__alibi_a',
      '__alibi_d',
      '__alibi_h',
      '__alibi_state',
      'own',
    ]);
    for (const name of ['__alibi_a', '__alibi_d', '__alibi_h', '__alibi_state'])
      expect(Object.getOwnPropertyDescriptor(host, name)).toMatchObject({
        enumerable: false,
        writable: false,
        configurable: true,
      });
  });

  it('keeps its state on the host, so a second install shares it', () => {
    const { host, r } = setup();
    const again = Recorder.install(host);
    again.openTest('t');
    host.__alibi_h!('a.ts:1');
    expect(r.closeTest('t', false)?.fns).toEqual(['a.ts:1']);
  });

  it('records nothing when installed disabled, and still loads', async () => {
    const host: Host = {};
    const r = Recorder.install(host, false);
    r.startFile();
    host.__alibi_h!('a.ts:1');
    host.__alibi_a!('decl:a.ts#x', 3);
    const loading = Promise.resolve(7);
    expect(host.__alibi_d!('a.ts:9')(loading)).toBe(loading);
    expect(await loading).toBe(7);
    expect(r.fileOut().file).toEqual({ fns: [], dyn: [] });
  });

  it('hands out plain data only', async () => {
    const { r, h, a, d } = setup();
    r.collected();
    h('a.ts:1');
    a('decl:a.ts#x', 7);
    r.hookStart('s', 'before');
    a('decl:a.ts#y', 3);
    r.hookEnd();
    r.openTest('t1');
    r.openTest('t2');
    h('a.ts:2');
    a('decl:a.ts#x', 5);
    await d(() => Promise.resolve(1), 'a.ts:3');
    const windows = [r.closeTest('t1', true), r.closeTest('t2', false)];
    const all = { windows, file: r.fileOut() };
    expect(structuredClone(all)).toEqual(all);
    expect(plain(all)).toBe(true);
  });
});

describe('import keys and hook phases', () => {
  it('hands a literal specifier on with the key, and marks an import without one', async () => {
    const { r, d } = setup();
    r.openTest('t');
    await d(() => Promise.resolve(1), 'a.ts:9', './lib');
    expect(r.closeTest('t', false)).toMatchObject({
      dyn: ['a.ts:9\n./lib'],
      unnamed: 0,
    });
    r.openTest('u');
    await d(() => Promise.resolve(1), 'a.ts:20');
    expect(r.closeTest('u', false)).toMatchObject({
      dyn: ['a.ts:20'],
      unnamed: 1,
    });
  });

  it('notes two hook phases open at once, and not phases one after the other', () => {
    const one = setup();
    one.r.hookStart('a', 'before');
    one.r.hookEnd();
    one.r.hookStart('b', 'before');
    one.r.hookEnd();
    expect(one.r.fileOut().hooksOverlap).toBe(0);
    const two = setup();
    two.r.hookStart('a', 'before');
    two.r.hookStart('b', 'before');
    two.r.hookEnd();
    two.r.hookEnd();
    expect(two.r.fileOut().hooksOverlap).toBe(1);
  });
});

describe('reads', () => {
  it("lands where a marker goes: the open tests, else the file; a write is the file run's", () => {
    const { r } = setup();
    r.read('presence', 'early.txt');
    r.collected();
    r.openTest('t1');
    r.read('content', 'a.txt');
    r.openTest('t2');
    r.read('listing', 'dir');
    r.wrote('out.txt');
    const w1 = r.closeTest('t1', false);
    r.read('subtree', 'tree');
    const w2 = r.closeTest('t2', false);
    r.read('content', '__snapshots__/a.spec.ts.snap');
    expect(w1?.reads).toEqual(['content:a.txt', 'listing:dir']);
    expect(w2?.reads).toEqual(['listing:dir', 'subtree:tree']);
    const out = r.fileOut();
    expect(out.reads).toEqual([
      'presence:early.txt',
      'content:__snapshots__/a.spec.ts.snap',
    ]);
    expect(out.wrote).toEqual(['out.txt']);
  });

  it("is the file's while a module loads, also inside a test window", async () => {
    const { r, d } = setup();
    r.openTest('t');
    let done: (v: number) => void = () => {};
    const p = d(() => new Promise<number>((ok) => (done = ok)), 'a.ts:9');
    r.read('content', 'data.json');
    done(1);
    await p;
    await tick();
    r.read('content', 'later.txt');
    expect(r.closeTest('t', false)?.reads).toEqual(['content:later.txt']);
    expect(r.fileOut().reads).toEqual(['content:data.json']);
  });

  it("in a suite hook phase is the file's, in a test's hook the test's", () => {
    const { r } = setup();
    r.collected();
    r.hookStart('s', 'before');
    r.read('content', 'all.txt');
    r.hookEnd();
    r.openTest('t');
    r.read('content', 'each.txt');
    expect(r.closeTest('t', false)?.reads).toEqual(['content:each.txt']);
    expect(r.fileOut().reads).toEqual(['content:all.txt']);
    expect(r.fileOut().hooks).toEqual([['s', 'before', []]]);
  });

  it('keys where a path leads apart from whether it is there: one path, three reads', () => {
    const { r } = setup();
    r.openTest('t');
    r.read('presence', 'd/l');
    r.read('link', 'd/l');
    r.read('real', 'd/l');
    r.read('real', 'd/l');
    expect(r.closeTest('t', false)?.reads).toEqual([
      'presence:d/l',
      'link:d/l',
      'real:d/l',
    ]);
    expect(FS_KINDS).toEqual(expect.arrayContaining(['link', 'real']));
  });

  it('keys what stat gives apart from presence: one path, two reads', () => {
    const { r } = setup();
    r.openTest('t');
    r.read('presence', 'd/f');
    r.read('stat', 'd/f');
    r.read('stat', 'd/f');
    expect(r.closeTest('t', false)?.reads).toEqual([
      'presence:d/f',
      'stat:d/f',
    ]);
    expect(FS_KINDS).toContain('stat');
  });

  it('adds no field to a window that read nothing, and none is kept for the next file', () => {
    const { r } = setup();
    r.read('content', 'a.txt');
    r.wrote('b.txt');
    r.openTest('t');
    expect(r.closeTest('t', false)).toEqual({
      fns: [],
      dyn: [],
      unnamed: 0,
      access: [],
      timedOut: 0,
    });
    r.startFile();
    expect(r.fileOut()).toMatchObject({ reads: [], wrote: [] });
  });
});

describe('code of a test whose window has closed', () => {
  const sleep = (ms: number) =>
    new Promise<void>((done) => setTimeout(done, ms));

  /** Test `a` opens, schedules `later` and closes; test `b` opens; then `later` runs. */
  async function after(r: Recorder, later: () => void, openB = true) {
    r.collected();
    const left = r.runAs('a', () => {
      r.openTest('a');
      return sleep(5).then(later);
    });
    r.closeTest('a', false);
    if (openB) r.runAs('b', () => r.openTest('b'));
    await left;
  }

  it('hands back the third argument of an access, also when installed disabled', () => {
    const { host, r } = setup();
    const value = { v: 1 };
    r.openTest('t');
    expect(host.__alibi_a!('decl:a.ts#x', 2, value)).toBe(value);
    expect(host.__alibi_a!('decl:a.ts#y', 1)).toBeUndefined();
    expect(r.closeTest('t', false)?.access).toEqual([
      ['decl:a.ts#x', 0, 1],
      ['decl:a.ts#y', 1, 0],
    ]);
    const off: Host = {};
    Recorder.install(off, false);
    expect(off.__alibi_a!('decl:a.ts#x', 2, value)).toBe(value);
  });

  it('is stray when it runs while another test is open, and still lands in that window', async () => {
    const { r, h } = setup();
    await after(r, () => h('a.ts:1'));
    expect(r.closeTest('b', false)?.fns).toEqual(['a.ts:1']);
    expect(r.fileOut().stray).toBe(1);
  });

  it('is stray for an access alone', async () => {
    const { r, a } = setup();
    await after(r, () => a('decl:a.ts#x', 2));
    expect(r.closeTest('b', false)?.access).toEqual([['decl:a.ts#x', 0, 1]]);
    expect(r.fileOut().stray).toBe(1);
  });

  it("with no window open is the file's, as before, and not stray", async () => {
    const { r, h } = setup();
    await after(r, () => h('a.ts:1'), false);
    expect(r.fileOut()).toMatchObject({ file: { fns: ['a.ts:1'] }, stray: 0 });
  });

  it('is not stray for its own window, for two open at once, or for code of no test', async () => {
    const { r, h } = setup();
    r.collected();
    const own = r.runAs('a', () => {
      r.openTest('a');
      return sleep(5).then(() => h('a.ts:1'));
    });
    r.runAs('b', () => r.openTest('b'));
    await own;
    h('lib.ts:1');
    expect(r.closeTest('a', false)?.fns).toEqual(['a.ts:1', 'lib.ts:1']);
    expect(r.closeTest('b', false)?.fns).toEqual(['a.ts:1', 'lib.ts:1']);
    expect(r.fileOut().stray).toBe(0);
  });

  describe('listeners', () => {
    function bus() {
      class Bus extends EventEmitter {}
      const s = setup();
      s.r.hear(Bus.prototype);
      s.r.collected();
      return { ...s, Bus, bus: new Bus() };
    }

    it('one a closed test added is stray when another test fires it, with once and prepend too', () => {
      for (const add of [
        'on',
        'addListener',
        'once',
        'prependListener',
      ] as const) {
        const { r, h, bus: e } = bus();
        r.runAs('a', () => {
          r.openTest('a');
          e[add]('x', () => h('a.ts:1'));
        });
        r.closeTest('a', false);
        r.runAs('b', () => {
          r.openTest('b');
          e.emit('x');
        });
        expect(r.closeTest('b', false)?.fns).toEqual(['a.ts:1']);
        expect(r.fileOut().stray).toBe(1);
      }
    });

    it('is not stray for a listener of the open test, of no test, or fired with no window open', () => {
      const { r, h, bus: e } = bus();
      e.on('load', () => h('lib.ts:1'));
      r.runAs('a', () => {
        r.openTest('a');
        e.on('x', () => h('a.ts:1'));
        e.emit('x');
        e.emit('load');
      });
      r.closeTest('a', false);
      e.emit('x');
      r.runAs('b', () => {
        r.openTest('b');
        e.emit('load');
      });
      expect(r.closeTest('b', false)?.fns).toEqual(['lib.ts:1']);
      expect(r.fileOut()).toMatchObject({
        file: { fns: ['a.ts:1'] },
        stray: 0,
      });
    });

    it('keeps what an emitter does: the arguments, this, the results, and one patch per host', () => {
      const { r, Bus, bus: e } = bus();
      const on = Bus.prototype.on;
      r.hear(Bus.prototype);
      expect(Bus.prototype.on).toBe(on);
      expect(Bus.prototype.addListener).toBe(on);
      const got: unknown[] = [];
      expect(
        e.on('x', function (this: unknown, ...args: unknown[]) {
          got.push(this === e, ...args);
        }),
      ).toBe(e);
      expect(e.emit('x', 1, 2)).toBe(true);
      expect(e.emit('none')).toBe(false);
      expect(got).toEqual([true, 1, 2]);
    });
  });
});

describe('which paths count', () => {
  const base = () =>
    realpathSync(mkdtempSync(join(tmpdir(), 'alibi-counted-')));

  it('a path inside the root, relative with /, the root itself as .', () => {
    const root = base();
    const c = counted(root);
    expect(c(join(root, 'a', 'b.txt'))).toBe('a/b.txt');
    expect(c(root)).toBe('.');
    expect(c(`${root}/a/../c.txt`)).toBe('c.txt');
  });

  it('nothing outside the root or under a node_modules folder, at any depth', () => {
    const root = base();
    const c = counted(root);
    expect(c(join(root, 'node_modules', 'p', 'i.js'))).toBeUndefined();
    expect(c(join(root, 'src', 'node_modules', 'p'))).toBeUndefined();
    expect(c(join(root, 'node_modules'))).toBeUndefined();
    expect(c(`${root}x/a.txt`)).toBeUndefined();
    expect(c('/elsewhere/a.txt')).toBeUndefined();
    expect(c(join(root, 'not_node_modules', 'a'))).toBe('not_node_modules/a');
  });

  it('a path reached through a linked folder counts, by its real path', () => {
    const root = base();
    mkdirSync(join(root, 'data'));
    const outside = base();
    symlinkSync(join(root, 'data'), join(outside, 'link'));
    const c = counted(root);
    expect(c(join(outside, 'link', 'x.txt'))).toBe('data/x.txt');
    expect(c(join(outside, 'link', 'missing', 'y.txt'))).toBe(
      'data/missing/y.txt',
    );
    symlinkSync(join(root, 'node_modules'), join(outside, 'nm'));
    expect(c(join(outside, 'nm', 'p.js'))).toBeUndefined();
  });

  it('a root given through a link answers both spellings relative to the real one', () => {
    const real = base();
    const outside = base();
    symlinkSync(real, join(outside, 'ws'));
    const c = counted(join(outside, 'ws'));
    expect(c(join(outside, 'ws', 'a.txt'))).toBe('a.txt');
    expect(c(join(real, 'a.txt'))).toBe('a.txt');
  });

  it('looks up the real path of each folder once, and never for a path under node_modules', () => {
    const asked: string[] = [];
    const c = counted('/ws', (p) => {
      asked.push(p);
      return p === '/ws' ? '/ws' : p.replace(/^\/tmp\b/, '/private/tmp');
    });
    expect(c('/tmp/ws/a.txt')).toBeUndefined();
    expect(c('/tmp/ws/b.txt')).toBeUndefined();
    expect(c('/tmp/x/node_modules/c.txt')).toBeUndefined();
    expect(asked).toEqual(['/ws', '/tmp/ws']);
  });
});

describe('reads outside the workspace', () => {
  it('a path outside the root and under no node_modules is outside; one inside, or under node_modules, is not', () => {
    expect(outsideRoot('/ws', '/tmp/a.txt')).toBe(true);
    expect(outsideRoot('/ws', '/wsx/a.txt')).toBe(true);
    expect(outsideRoot('/ws', '/ws')).toBe(false);
    expect(outsideRoot('/ws', '/ws/a.txt')).toBe(false);
    expect(outsideRoot('/ws', '/tmp/node_modules/a.js')).toBe(false);
  });

  it("kept once each, sorted, present only when there is one; a read by vitest's own code (or the tool's) is not kept", () => {
    const { r } = setup();
    expect(r.fileOut()).not.toHaveProperty('outside');
    const byVitest = runInThisContext('(r) => r.outside("/tmp/v.txt")', {
      filename: '/w/node_modules/vitest/dist/chunks/index.js',
    }) as (rec: Recorder) => void;
    byVitest(r);
    expect(r.fileOut()).not.toHaveProperty('outside');
    const bySpec = runInThisContext('(r, p) => r.outside(p)', {
      filename: '/w/src/a.spec.ts',
    }) as (rec: Recorder, path: string) => void;
    bySpec(r, '/tmp/b.txt');
    bySpec(r, '/tmp/a.txt');
    bySpec(r, '/tmp/b.txt');
    expect(r.fileOut().outside).toEqual(['/tmp/a.txt', '/tmp/b.txt']);
    const { r: own } = setup();
    own.outside('/tmp/c.txt');
    expect(own.fileOut()).not.toHaveProperty('outside');
  });
});

describe('a test that ended past the last hook', () => {
  it('hands out how the test ended only when told', () => {
    const { r } = setup();
    r.openTest('a');
    r.openTest('b');
    expect(r.closeTest('a', false, 'skip')?.ended).toBe('skip');
    expect(r.closeTest('b', false)).not.toHaveProperty('ended');
  });

  it('drops a window still open when the test is over; its later code is stray in the next window', async () => {
    const { r, h } = setup();
    r.collected();
    const left = r.runAs('a', () => {
      r.openTest('a');
      return new Promise<void>((done) => setTimeout(done, 5)).then(() =>
        h('a.ts:1'),
      );
    });
    r.over('a');
    r.runAs('b', () => r.openTest('b'));
    await left;
    expect(r.closeTest('a', false)).toBeUndefined();
    expect(r.closeTest('b', false)?.fns).toEqual(['a.ts:1']);
    expect(r.fileOut().stray).toBe(1);
  });
});

describe('a read of the runner list', () => {
  /** A function that calls back from a module at `path` under a fresh folder: the frame the recorder sees. */
  async function caller(path: string): Promise<(fn: () => void) => void> {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-caller-')));
    const file = join(dir, ...path.split('/'));
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, 'export const call = (fn) => fn();\n');
    return (
      (await import(pathToFileURL(file).href)) as {
        call: (fn: () => void) => void;
      }
    ).call;
  }

  it('while the file loads or collects, the file reflects', () => {
    const { r } = setup();
    r.listed();
    expect(r.fileOut().reflects).toBe(1);
  });

  it('by the code of an open test, that test reflects and no other', () => {
    const { r } = setup();
    r.collected();
    r.runAs('a', () => r.openTest('a'));
    r.runAs('b', () => r.openTest('b'));
    r.runAs('a', () => r.listed());
    expect(r.closeTest('a', false)?.reflects).toBe(1);
    expect(r.closeTest('b', false)).not.toHaveProperty('reflects');
    expect(r.fileOut()).not.toHaveProperty('reflects');
  });

  it('in a hook phase, the file reflects', () => {
    const { r } = setup();
    r.collected();
    r.hookStart('', 'before');
    r.listed();
    r.hookEnd();
    expect(r.fileOut().reflects).toBe(1);
  });

  it("by code no open test owns: vitest's own is nothing, any other makes the file reflect", async () => {
    const vitest = await caller('node_modules/vitest/dist/run.js');
    const user = await caller('lib/user.mjs');
    const quiet = setup();
    quiet.r.collected();
    quiet.r.openTest('t');
    vitest(() => quiet.r.listed());
    expect(quiet.r.closeTest('t', false)).not.toHaveProperty('reflects');
    expect(quiet.r.fileOut()).not.toHaveProperty('reflects');
    const loud = setup();
    loud.r.collected();
    loud.r.openTest('t');
    user(() => loud.r.listed());
    expect(loud.r.closeTest('t', false)).not.toHaveProperty('reflects');
    expect(loud.r.fileOut().reflects).toBe(1);
  });

  it('by the code of a test that has ended, the file reflects', () => {
    const { r } = setup();
    r.collected();
    let later = () => {};
    r.runAs('a', () => {
      r.openTest('a');
      later = AsyncResource.bind(() => r.listed());
    });
    r.closeTest('a', false);
    r.runAs('b', () => r.openTest('b'));
    later();
    expect(r.closeTest('b', false)).not.toHaveProperty('reflects');
    expect(r.fileOut().reflects).toBe(1);
  });
});

describe("a read of a task's id", () => {
  async function caller(path: string): Promise<(fn: () => void) => void> {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-caller-')));
    const file = join(dir, ...path.split('/'));
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, 'export const call = (fn) => fn();\n');
    return (
      (await import(pathToFileURL(file).href)) as {
        call: (fn: () => void) => void;
      }
    ).call;
  }

  it("by an open test's own code that is not vitest's, that test reflects and no other", async () => {
    const user = await caller('src/a.spec.ts');
    const { r } = setup();
    r.collected();
    r.runAs('a', () => r.openTest('a'));
    r.runAs('b', () => r.openTest('b'));
    r.runAs('a', () => user(() => r.identified()));
    expect(r.closeTest('a', false)?.reflects).toBe(1);
    expect(r.closeTest('b', false)).not.toHaveProperty('reflects');
    expect(r.fileOut()).not.toHaveProperty('reflects');
  });

  it("by vitest's own code inside a test's run, in a hook phase, or with no window: nothing", async () => {
    const vitest = await caller('node_modules/vitest/dist/chunks/run.js');
    const { r } = setup();
    r.collected();
    r.runAs('a', () => {
      r.openTest('a');
      vitest(() => r.identified());
    });
    r.hookStart('', 'before');
    vitest(() => r.identified());
    r.hookEnd();
    expect(r.closeTest('a', false)).not.toHaveProperty('reflects');
    vitest(() => r.identified());
    expect(r.fileOut()).not.toHaveProperty('reflects');
  });

  it('by other code no open test owns, in a hook phase too: the file reflects', async () => {
    const user = await caller('lib/user.mjs');
    for (const hook of [false, true]) {
      const { r } = setup();
      r.collected();
      if (hook) r.hookStart('', 'before');
      user(() => r.identified());
      expect(r.fileOut().reflects).toBe(1);
    }
  });
});

describe("a read of a list by vitest's code that project code called", () => {
  async function caller(path: string): Promise<(fn: () => void) => void> {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-caller-')));
    const file = join(dir, ...path.split('/'));
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, 'export const call = (fn) => fn();\n');
    return (
      (await import(pathToFileURL(file).href)) as {
        call: (fn: () => void) => void;
      }
    ).call;
  }

  it("40 vitest frames above the spec's: the open test reflects, and no other", async () => {
    const user = await caller('src/a.spec.ts');
    const vitest = await caller('node_modules/vitest/dist/chunks/index.js');
    const { r } = setup();
    r.collected();
    r.runAs('a', () => r.openTest('a'));
    r.runAs('b', () => r.openTest('b'));
    const deep = (n: number): void =>
      n === 0 ? vitest(() => r.listed()) : vitest(() => deep(n - 1));
    r.runAs('a', () => user(() => deep(40)));
    expect(r.closeTest('a', false)?.reflects).toBe(1);
    expect(r.closeTest('b', false)).not.toHaveProperty('reflects');
    expect(r.fileOut()).not.toHaveProperty('reflects');
  });

  it("under the spec's frame: the open test reflects; with no project frame, nothing", async () => {
    const user = await caller('src/a.spec.ts');
    const vitest = await caller('node_modules/vitest/dist/chunks/run.js');
    const { r } = setup();
    r.collected();
    r.runAs('a', () => r.openTest('a'));
    r.runAs('b', () => r.openTest('b'));
    r.runAs('a', () => user(() => vitest(() => r.listed())));
    r.runAs('b', () => vitest(() => r.listed()));
    expect(r.closeTest('a', false)?.reflects).toBe(1);
    expect(r.closeTest('b', false)).not.toHaveProperty('reflects');
    expect(r.fileOut()).not.toHaveProperty('reflects');
  });

  it('after an await in project code, through its async frame: the test reflects', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'alibi-caller-')));
    const file = join(dir, 'src', 'b.spec.ts');
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(
      file,
      'export const later = async (fn) => { await new Promise((r) => setTimeout(r, 1)); await fn(); };\n',
    );
    const { later } = (await import(pathToFileURL(file).href)) as {
      later: (fn: () => Promise<void>) => Promise<void>;
    };
    const vitest = await caller('node_modules/vitest/dist/chunks/index.js');
    const { r } = setup();
    r.collected();
    await r.runAs('a', async () => {
      r.openTest('a');
      await later(async () => {
        await Promise.resolve();
        vitest(() => r.listed());
      });
    });
    expect(r.closeTest('a', false)?.reflects).toBe(1);
  });

  it('with no window open and no hook phase: the file reflects', async () => {
    const user = await caller('lib/user.mjs');
    const vitest = await caller('node_modules/vitest/dist/chunks/index.js');
    const { r } = setup();
    r.collected();
    user(() => vitest(() => r.listed()));
    expect(r.fileOut().reflects).toBe(1);
  });

  it("for now: an id read by vitest's code under the spec's frame is vitest's own, as before", async () => {
    const user = await caller('src/a.spec.ts');
    const vitest = await caller('node_modules/vitest/dist/chunks/index.js');
    const { r } = setup();
    r.collected();
    r.runAs('a', () => r.openTest('a'));
    r.runAs('a', () => user(() => vitest(() => r.identified())));
    expect(r.closeTest('a', false)).not.toHaveProperty('reflects');
  });
});
