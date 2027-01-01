/**
 * Pins that a `meshSync` boot starts a session or ends the handle. A raise of anything the boot asks
 * (`emit.added`, the write policy, the document, a synchronous watcher) ends it `ejected` with the reason `'boot'`: reported once, told once, nothing left running, and
 * what the app wrote reads outstanding. A handle that code the boot asked has closed builds nothing
 * more. Each script also runs with nothing raising, and with an outbox once more to see what the next
 * handle over the same key gets, and once to see what `clearOutbox()` does.
 *
 * A transport that raises is no raise of the boot but a lost connection, at the boot as later.
 */
import {
  createEnvironmentInjector,
  EnvironmentInjector,
  signal,
  type WritableSignal,
} from '@angular/core';
import { createWatch } from '@angular/core/primitives/signals';
import { TestBed } from '@angular/core/testing';
import { createRelay } from '@mmstack/mesh-protocol';
import {
  createJournal,
  OP_PROTO_VERSION,
  storeJournalPort,
  type JournalStore,
} from '@mmstack/primitives/core';
import { meshSync, type MeshSyncOptions } from './mesh-sync';
import type { JournalRecord } from './session-journal';
import { SESSION_JOURNAL_OPTIONS } from './session-journal-handle';
import { installFakeLocks } from './testing/fake-locks';
import { mapJournalStore, plantBatch } from './testing/journal-kv';
import { directTransport, type MeshTransportFactory } from './transport';

type Doc = { a: number; items: Record<string, { n: number }> };

const settle = async (): Promise<void> => {
  for (let k = 0; k < 4; k++) {
    for (let i = 0; i < 20; i++) {
      await Promise.resolve();
      TestBed.tick();
    }
    await new Promise<void>((r) => setTimeout(r, 0));
  }
};

/** What `ask` answers, or what it threw. */
const answer = (ask: () => boolean): boolean | string => {
  try {
    return ask();
  } catch (e) {
    return `threw: ${(e as Error).message}`;
  }
};

const waits = (ask: () => Promise<void>): { now: string } => {
  try {
    return watched(ask());
  } catch (e) {
    return { now: `threw: ${(e as Error).message}` };
  }
};

const watched = (p: Promise<void>): { now: string } => {
  const out = { now: 'pending' };
  p.then(
    () => (out.now = 'resolved'),
    (e: Error) => (out.now = e.message),
  );
  return out;
};

type Listen = (event: string, cb: (reason: unknown) => void) => void;
const node = (globalThis as unknown as { process: { on: Listen; off: Listen } })
  .process;

const words = (e: unknown): string => {
  const said = e instanceof Error ? e.message : String(e);
  if (said.includes('this tail cannot be restored')) return 'tail refused';
  if (said.includes('the document did not take a value')) return 'not taken';
  return said;
};

let reported: string[] = [];
let unhandled: string[] = [];
let undo: (() => void)[] = [];

beforeEach(() => {
  reported = [];
  unhandled = [];
  const seen: string[] = unhandled;
  const on = (reason: unknown): void => void seen.push(words(reason));
  node.on('unhandledRejection', on);
  const g = globalThis as { reportError?: (e: unknown) => void };
  const prev = Object.getOwnPropertyDescriptor(g, 'reportError');
  Object.defineProperty(g, 'reportError', {
    configurable: true,
    writable: true,
    value: (e: unknown) => void reported.push(words(e)),
  });
  const locks = installFakeLocks();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  undo = [
    () => node.off('unhandledRejection', on),
    () => {
      if (prev) Object.defineProperty(g, 'reportError', prev);
      else delete g.reportError;
    },
    () => locks.restore(),
    () => warn.mockRestore(),
  ];
});
afterEach(() => undo.forEach((f) => f()));

const raise = (what: string) => (): never => {
  throw new Error(`${what} raised`);
};

/** What the saved outbox holds before the boot under test; `null`: the handle has no outbox. */
type Box =
  | null
  /** An origin, nothing pending. */
  | 'clean'
  /** A write of this client, `a: 7`, never sent. */
  | 'pending'
  /** That, and a write that used up the sequence numbers. */
  | 'spent'
  /** That, and a write of another writer. */
  | 'incompatible'
  /** 32 batches and no origin: the first record stored makes the journal write a snapshot. */
  | 'long'
  /** Nothing this build can read: the boot runs over memory. */
  | 'unreadable';

async function world(box: Box) {
  const relay = createRelay();
  const data = new Map<string, unknown>();
  const disk = mapJournalStore(data);
  const on = {
    added: undefined as (() => void) | undefined,
    canWrite: undefined as (() => boolean | void) | undefined,
    onMessage: undefined as (() => void) | undefined,
    read: undefined as (() => void) | undefined,
    snapshot: undefined as (() => void) | undefined,
    eject: undefined as (() => void) | undefined,
    refuse: false,
    /** Asked as the document compares a value it is set to. */
    compare: undefined as (() => void) | undefined,
  };
  const count = { asked: 0, open: 0 };
  const ejects: string[] = [];
  const offline: MeshTransportFactory = () => ({
    send: () => undefined,
    onMessage: () => () => undefined,
    onClose: () => () => undefined,
    close: () => undefined,
  });
  const base = directTransport(relay, { writer: 'wa' });
  const online: MeshTransportFactory = () => {
    const t = base();
    count.open++;
    return {
      send: (m) => t.send(m),
      onMessage: (cb) => {
        on.onMessage?.();
        return t.onMessage(cb);
      },
      onClose: (cb) => t.onClose(cb),
      close: () => {
        count.open--;
        t.close();
      },
    };
  };
  const store: JournalStore = {
    ...disk,
    claim: (key, value, rank) => {
      if (key.endsWith(':snap')) on.snapshot?.();
      return disk.claim(key, value, rank);
    },
  };
  const boot = (over: Partial<MeshSyncOptions> = {}) => {
    const held = signal<Doc>(
      { a: 0, items: {} },
      {
        equal: (o, n) => {
          on.compare?.();
          return on.refuse || o === n;
        },
      },
    );
    const doc = Object.assign(
      (): Doc => {
        on.read?.();
        return held();
      },
      {
        set: (v: Doc) => held.set(v),
        update: (f: (v: Doc) => Doc) => held.update(f),
        asReadonly: () => held.asReadonly(),
      },
    ) as unknown as WritableSignal<Doc>;
    const mesh = meshSync(doc, {
      room: 'm',
      writer: 'wa',
      transport: online,
      injector: createEnvironmentInjector(
        [],
        TestBed.inject(EnvironmentInjector),
      ),
      emit: {
        added: () => {
          count.asked++;
          on.added?.();
          return 'whole';
        },
      },
      policy: { canWrite: () => on.canWrite?.() ?? true },
      onEject: (reason) => {
        ejects.push(reason);
        on.eject?.();
      },
      ...(box ? { outbox: { key: 'k', store } } : {}),
      ...over,
    });
    const put = (key: string): void =>
      held.set({ ...held(), items: { ...held().items, [key]: { n: 1 } } });
    return { doc: held, mesh, put };
  };

  if (box === 'long') for (let i = 0; i < 32; i++) plantBatch(data, 'k', []);
  else if (box === 'unreadable') data.set('k:log', 'damaged');
  else if (box) {
    const before = boot(box === 'clean' ? {} : { transport: offline });
    await settle();
    before.doc.set({ a: 7, items: {} });
    await settle();
    before.mesh.close();
    await settle();
  }
  if (box === 'spent' || box === 'incompatible') {
    const journal = createJournal(
      storeJournalPort(disk, 'k'),
      SESSION_JOURNAL_OPTIONS,
    );
    const { state } = await journal.load();
    const spent = box === 'spent';
    const write: JournalRecord = {
      k: 'write',
      env: {
        origin: state.origin as string,
        writer: spent ? 'wa' : 'other',
        version: spent ? Number.MAX_SAFE_INTEGER : 2,
        proto: OP_PROTO_VERSION,
        instance: '',
        policyVersion: 0,
        hlc: { p: Date.now() + 1, l: 0 },
        ops: [{ kind: 'set', path: ['a'], next: 8, cites: [], epoch: 0 }],
      },
      intent: { raws: [], bump: false },
    };
    await journal.record([write]);
    journal.close();
  }
  count.open = 0;
  ejects.length = 0;
  const records = (): string => JSON.stringify([...data]);
  return { on, count, ejects, boot, records };
}

type World = Awaited<ReturnType<typeof world>>;
type Booted = ReturnType<World['boot']>;

type Case = {
  readonly box: Box;
  /** A write is made while the boot is held. */
  readonly held: boolean;
  readonly over?: Partial<MeshSyncOptions>;
  /** Sets what raises; not called by the control. */
  readonly arm: (w: World, b: Booted) => void;
};

/** Boots, lets the armed code do its work, and answers what the handle then shows. */
async function run(c: Case, armed = true) {
  const w = await world(c.box);
  const before = w.records();
  const b = w.boot(c.over);
  const early = watched(b.mesh.whenAcked());
  if (c.held) b.put('held');
  if (armed) c.arm(w, b);
  await settle();
  Object.assign(w.on, {
    added: undefined,
    canWrite: undefined,
    onMessage: undefined,
    read: undefined,
    snapshot: undefined,
    refuse: false,
    compare: undefined,
  });
  const late = waits(() => b.mesh.whenAcked());
  await settle();
  const { status, reason } = b.mesh.health();
  const asked = w.count.asked;
  const shown = {
    status: b.mesh.status(),
    health: reason === undefined ? status : `${status}: ${reason}`,
    ejects: [...w.ejects],
    reported: [...reported],
    acked: answer(b.mesh.acked),
    early: early.now,
    late: late.now,
    open: w.count.open,
  };
  b.put('later');
  await settle();
  const out = {
    ...shown,
    ackedAfter: answer(b.mesh.acked),
    watched: w.count.asked > asked,
    unhandled: [...unhandled],
  };
  return { w, b, out, untouched: () => w.records() === before };
}

const LIVE = {
  status: 'live',
  health: 'live',
  ejects: [],
  reported: [],
  acked: true,
  early: 'resolved',
  late: 'resolved',
  open: 1,
  ackedAfter: true,
  watched: true,
  unhandled: [],
};
const ended = (raised: string) => ({
  status: 'ejected',
  health: 'ejected: boot',
  ejects: ['boot'],
  reported: [raised],
  acked: false,
  early: 'boot',
  late: 'boot',
  open: 0,
  ackedAfter: false,
  watched: false,
  unhandled: [] as string[],
});
const CLOSED = {
  ...ended(''),
  status: 'closed',
  health: 'offline',
  ejects: [],
  reported: [],
  early: 'closed',
  late: 'closed',
};

const next = async (w: World) => {
  const { doc, mesh } = w.boot();
  await settle();
  const out = { status: mesh.status(), a: doc().a, items: doc().items };
  mesh.close();
  await settle();
  return out;
};

const once = (f: () => void): (() => void) => {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    f();
  };
};

const RAISES: Record<
  string,
  Case & {
    readonly raised: string;
    /** The next handle over the same key; it boots with nothing raising. */
    readonly next?: { status: string; a: number; items: object };
    /** The boot handed nothing to storage. */
    readonly untouched?: boolean;
    readonly early?: string;
  }
> = {
  'emit.added raises once, no outbox': {
    box: null,
    held: true,
    arm: (w) => (w.on.added = once(raise('added'))),
    raised: 'added raised',
  },
  'emit.added always raises, no outbox': {
    box: null,
    held: true,
    arm: (w) => (w.on.added = raise('added')),
    raised: 'added raised',
  },
  'emit.added raises once, a clean outbox': {
    box: 'clean',
    held: true,
    arm: (w) => (w.on.added = once(raise('added'))),
    raised: 'added raised',
    next: { status: 'live', a: 7, items: {} },
    untouched: true,
  },
  'emit.added always raises, a clean outbox': {
    box: 'clean',
    held: true,
    arm: (w) => (w.on.added = raise('added')),
    raised: 'added raised',
    next: { status: 'live', a: 7, items: {} },
    untouched: true,
  },
  'emit.added raises once, a pending outbox': {
    box: 'pending',
    held: true,
    arm: (w) => (w.on.added = once(raise('added'))),
    raised: 'added raised',
    next: { status: 'live', a: 7, items: {} },
    untouched: true,
  },
  'emit.added always raises, a pending outbox': {
    box: 'pending',
    held: true,
    arm: (w) => (w.on.added = raise('added')),
    raised: 'added raised',
    next: { status: 'live', a: 7, items: {} },
    untouched: true,
  },
  'the document cannot be read as the replica is built': {
    box: 'pending',
    held: true,
    arm: (w) => (w.on.added = () => (w.on.read = raise('read'))),
    raised: 'read raised',
    next: { status: 'live', a: 7, items: {} },
    untouched: true,
  },
};

describe('meshSync: a boot starts a session or ends the handle', () => {
  for (const [name, c] of Object.entries(RAISES)) {
    it(`${name}: ended 'boot', reported once, nothing left running`, async () => {
      const { out, untouched } = await run(c);
      expect(out).toEqual({
        ...ended(c.raised),
        ...(c.early ? { early: c.early } : {}),
      });
      if (c.untouched) expect(untouched()).toBe(true);
    });

    it(`control, nothing raises: ${name}`, async () => {
      const { out, b } = await run(c, false);
      expect(out).toEqual(LIVE);
      b.mesh.close();
    });

    if (!c.box) continue;
    it(`${name}: the next handle over the key gets the lock`, async () => {
      const { w } = await run(c);
      expect(await next(w)).toEqual(c.next);
    });

    it(`${name}: clearOutbox() resolves, and the next boot is live`, async () => {
      const { w, b } = await run(c);
      const cleared = watched(b.mesh.clearOutbox());
      await settle();
      expect(cleared.now).toBe('resolved');
      expect(await next(w)).toMatchObject({ status: 'live', items: {} });
    });
  }

  // the saved writes themselves cannot be continued: the same end at every boot, until a clear
  const RESTORES: Record<
    string,
    { box: Box; refuse: boolean; raised: string; untouched: boolean }
  > = {
    'the stored tail leaves no number for the next write': {
      box: 'spent',
      refuse: false,
      raised: 'tail refused',
      untouched: true,
    },
    'the document does not take the restored change': {
      box: 'pending',
      refuse: true,
      raised: 'not taken',
      untouched: true,
    },
    'the document does not take the restored change, beside a write judged incompatible':
      {
        box: 'incompatible',
        refuse: true,
        raised: 'not taken',
        untouched: false,
      },
  };
  for (const [name, c] of Object.entries(RESTORES)) {
    const script: Case = {
      box: c.box,
      held: false,
      arm: (w) => (w.on.refuse = c.refuse),
    };
    it(`${name}: ended 'boot', and so is the next boot; clearOutbox() is the way on`, async () => {
      const { w, b, out, untouched } = await run(script);
      expect(out).toEqual(ended(c.raised));
      expect(b.mesh.conflicts()).toEqual([]);
      expect(b.mesh.unstored()).toEqual([]);
      if (c.untouched) expect(untouched()).toBe(true);
      w.on.refuse = c.refuse;
      const second = w.boot();
      await settle();
      expect(second.mesh.health()).toMatchObject({
        status: 'ejected',
        reason: 'boot',
      });
      const cleared = watched(second.mesh.clearOutbox());
      await settle();
      expect(cleared.now).toBe('resolved');
      w.on.refuse = false;
      expect(await next(w)).toEqual({ status: 'live', a: 0, items: {} });
      expect(unhandled).toEqual([]);
    });
  }
  for (const box of ['pending', 'incompatible'] as const)
    it(`control, the document takes the restored change (${box}): live`, async () => {
      const { out, b } = await run({ box, held: false, arm: () => undefined });
      expect(out).toEqual(LIVE);
      expect(b.mesh.unstored()).toHaveLength(box === 'pending' ? 0 : 1);
      b.mesh.close();
    });

  for (const raises of [false, true])
    it(`the document ${raises ? 'cannot' : 'can'} be read as whenReady lets the boot begin: ${raises ? "ended 'boot'" : 'live'}`, async () => {
      const { out, b } = await run(
        {
          box: 'clean',
          held: false,
          over: { whenReady: () => Promise.resolve() },
          arm: (w) => (w.on.read = raise('read')),
        },
        raises,
      );
      expect(out).toEqual(raises ? ended('read raised') : LIVE);
      b.mesh.close();
    });

  for (const raises of [false, true])
    it(`a synchronous watcher ${raises ? 'raises' : 'does not raise (control)'} as the journal opens: the first record it drops is caught`, async () => {
      let watch: ReturnType<typeof createWatch> | undefined;
      const { out, b } = await run({
        box: null,
        held: true,
        arm: (w, { mesh }) => {
          let armed = false;
          watch = createWatch(
            () => void mesh.health(),
            () => {
              if (!armed) return;
              armed = false;
              raise('watcher')();
            },
            true,
          );
          // asked between the load's answer and the journal's opening
          w.on.added = once(() => {
            watch?.run();
            armed = raises;
          });
        },
      });
      watch?.destroy();
      expect(out).toEqual(raises ? ended('watcher raised') : LIVE);
      b.mesh.close();
    });

  it('whenAcked() and then clearOutbox() asked before the boot, nothing written: the wait resolves before the clear discards', async () => {
    let clear = { now: 'not asked' };
    const { out } = await run({
      box: 'unreadable',
      held: false,
      arm: (_w, b) => (clear = watched(b.mesh.clearOutbox())),
    });
    expect({ early: out.early, clear: clear.now, late: out.late }).toEqual({
      early: 'resolved',
      clear: 'resolved',
      late: 'cleared',
    });
  });

  // a rule that raises has not answered: the relay judges the write
  for (const [name, c] of Object.entries({
    'a restored write': { box: 'pending', held: false },
    'a held write, no outbox': { box: null, held: true },
    'a held write, a clean outbox': { box: 'clean', held: true },
  } as const))
    it(`the policy raises on ${name}: live and saved, and the raise is reported`, async () => {
      const { out, b } = await run({
        ...c,
        arm: (w) => (w.on.canWrite = raise('policy')),
      });
      expect(new Set(out.reported)).toEqual(new Set(['policy raised']));
      expect({ ...out, reported: [] }).toEqual({ ...LIVE, reported: [] });
      b.mesh.close();
    });

  it.each([null, 'clean'] as const)(
    "the transport's onMessage raises once (outbox: %s): reported, and the next connection is live",
    async (box) => {
      const { out, b } = await run({
        box,
        held: true,
        arm: (w) =>
          (w.on.onMessage = () => {
            w.on.onMessage = undefined;
            raise('onMessage')();
          }),
      });
      expect(out).toMatchObject({
        status: 'reconnecting',
        reported: ['onMessage raised'],
      });
      await vi.waitFor(() => expect(b.mesh.status()).toBe('live'), 5_000);
      await b.mesh.whenAcked();
      expect(b.mesh.acked()).toBe(true);
      b.mesh.close();
    },
  );

  it('an onEject that calls close() leaves the same ending', async () => {
    {
      const c = RAISES['emit.added raises once, a pending outbox'];
      const { out, w } = await run({
        ...c,
        arm: (w, b) => {
          c.arm(w, b);
          w.on.eject = () => b.mesh.close();
        },
      });
      expect(out).toEqual(ended(c.raised));
      expect(await next(w)).toEqual(c.next);
    }
  });

  it("a watcher that raises as the handle ends: the boot's raise is reported first, then that one", async () => {
    let watch: ReturnType<typeof createWatch> | undefined;
    const { out } = await run({
      box: 'pending',
      held: false,
      arm: (w, { mesh }) => {
        w.on.canWrite = () => {
          let armed = true;
          watch = createWatch(
            () => void mesh.status(),
            () => {
              if (armed) raise('watcher')();
              armed = false;
            },
            true,
          );
          watch.run();
          return raise('policy')();
        };
      },
    });
    watch?.destroy();
    expect(out).toEqual({
      ...ended('policy raised'),
      reported: ['policy raised', 'watcher raised'],
    });
  });
});

describe('meshSync: a boot closed by the code it asks builds nothing more', () => {
  const closes =
    (then: () => void = () => undefined) =>
    (w: World, b: Booted): void => {
      w.on.added = once(() => {
        b.mesh.close();
        then();
      });
    };

  it('emit.added closes as the held writes are taken, a pending outbox', async () => {
    const { out, w } = await run({ box: 'pending', held: true, arm: closes() });
    expect(out).toEqual(CLOSED);
    expect(await next(w)).toEqual({ status: 'live', a: 7, items: {} });
  });

  for (const box of [null, 'clean'] as const)
    it(`emit.added closes when it is asked the second time, ${box ?? 'no'} outbox: the held write reads outstanding`, async () => {
      const { out } = await run({
        box,
        held: true,
        arm: (w, b) => {
          w.on.added = () => {
            w.on.added = () => b.mesh.close();
          };
        },
      });
      expect(out).toEqual(CLOSED);
    });

  it('emit.added closes and then raises: closed stands, and the raise is reported', async () => {
    const { out } = await run({
      box: 'pending',
      held: true,
      arm: closes(raise('added')),
    });
    expect(out).toEqual({ ...CLOSED, reported: ['added raised'] });
  });

  it('the policy closes on a restored write', async () => {
    const { out, w } = await run({
      box: 'pending',
      held: false,
      arm: (w, b) => (w.on.canWrite = () => b.mesh.close()),
    });
    expect(out).toEqual(CLOSED);
    expect(await next(w)).toEqual({ status: 'live', a: 7, items: {} });
  });

  it('a read of the document closes as the replica is built: no saved write is judged after it', async () => {
    let judged = 0;
    const { out } = await run({
      box: 'pending',
      held: true,
      arm: (w, b) => {
        w.on.added = () => (w.on.read = () => b.mesh.close());
        w.on.canWrite = () => void judged++;
      },
    });
    expect(out).toEqual(CLOSED);
    expect(judged).toBe(0);
  });

  it('the document closes as it takes the restored change: the replica refuses to end there, and is gone after', async () => {
    let refused = '';
    const { out } = await run({
      box: 'pending',
      held: false,
      arm: (w, b) => {
        w.on.compare = once(() => {
          try {
            b.mesh.close();
          } catch (e) {
            refused = (e as Error).message;
          }
        });
      },
    });
    expect(refused).toContain('destroy was called by code that is only asked');
    expect(out).toEqual(CLOSED);
  });

  it('the policy refuses a held write: ejected with its reason, the write reads outstanding, and the replica is gone', async () => {
    const { out, b } = await run({
      box: 'clean',
      held: true,
      arm: (w) => (w.on.canWrite = () => false),
    });
    expect(out).toEqual({
      ...ended(''),
      health: 'ejected: can-write',
      ejects: ['can-write'],
      reported: [],
      early: 'can-write',
      late: 'can-write',
    });
    b.mesh.close();
  });

  for (const [name, then] of [
    ['allows it', () => true],
    ['refuses it', () => false],
    ['raises', raise('policy')],
  ] as const)
    it(`the policy closes on a held write and ${name}: the write reads outstanding`, async () => {
      const { out } = await run({
        box: 'clean',
        held: true,
        arm: (w, b) => {
          w.on.canWrite = () => {
            b.mesh.close();
            return then();
          };
        },
      });
      expect(out).toEqual({
        ...CLOSED,
        reported: name === 'raises' ? ['policy raised'] : [],
      });
    });

  for (const fails of [false, true])
    it(`the journal ${fails ? 'had ended' : 'runs (control)'} as the saved writes are read: ${fails ? "ejected 'storage', and the replica is gone" : 'live'}`, async () => {
      const { out, b } = await run(
        {
          box: 'long',
          held: true,
          arm: (w) => (w.on.snapshot = raise('store')),
        },
        fails,
      );
      expect(out).toEqual(
        fails
          ? {
              ...ended(''),
              health: 'storage: storage',
              ejects: ['storage'],
              reported: [],
              early: 'storage',
              late: 'storage',
            }
          : LIVE,
      );
      b.mesh.close();
    });
});
