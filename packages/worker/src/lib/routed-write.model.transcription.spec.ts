import { Injector } from '@angular/core';
import { createWatch } from '@angular/core/primitives/signals';
import { TestBed } from '@angular/core/testing';
import {
  createStoreContext,
  store,
  validateEnvelope,
  type WritableSignalStore,
} from '@mmstack/primitives/core';
import {
  createWorkerHost,
  storeFrontierEquals,
  type StoreFrontier,
  type WorkerEnvelope,
  UNKNOWN_FRONTIER,
} from '@mmstack/worker/host';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { manualLink } from '../testing/harness';
import { REPAIRED, follow, type Bounds } from '../testing/routed-write-model';
import {
  connectWorker,
  WorkerCrashedError,
  WorkerWriteRefusedError,
} from './connect-worker';
import { workerStore } from './worker-store';

// The routed write on the real host and the real replica: the scripted runs of
// `routed-write.model.spec.ts` step by step, then what that model leaves out about one replica:
// where an outcome is told (a promise, or the replica's list of failed writes), edits that leave
// with a `write()`, recipes that change the connection, and what `applied` is after a checkpoint.
//
// Nothing moves on the link until a scenario delivers it. Every write has its own key, so a
// document shows which writes it holds: the replica's write 1 is `w1`, the owner's is `o1`. A
// write the door refuses sets an empty key, which no path may hold; a write the port cannot carry
// holds a function. Each scenario ends with the checks of `World.check`: on every connection the
// posted versions rise strictly, no outcome is told in two places, and every fault was a fault.
//
// A scenario listed in `RED` is one the code does not meet yet: it runs under `it.fails`, so the
// file is green while the defect stands and turns red when the defect is fixed. Fixing one means
// removing its name from `RED`.
//
// NON-COVERAGE: the owner's door beyond one kind of bad path, a raise in a `receive` on either
// side beyond the one that leaves an own write untold, a peer of another protocol version, more
// than one replica, and what else a recipe that throws leaves (worker-store-faults.spec.ts).

const RED: ReadonlySet<string> = new Set<string>();

type Doc = {
  cells: Record<string, number>;
  bad: Record<string, Record<string, number>>;
};
type Kind = 'ok' | 'bad' | 'raw';
type Link = ReturnType<typeof manualLink>;
type Sync = Extract<WorkerEnvelope, { type: 'store:sync' }>;

type Connection = {
  readonly link: Link;
  /** What the client handed to the port, and of that what the port took. */
  readonly attempts: WorkerEnvelope[];
  readonly posted: WorkerEnvelope[];
  /** What the host posted. */
  readonly answered: WorkerEnvelope[];
};

/** What the caller of a `write()` heard. */
type Told = { state: string; error?: unknown };

const NAMES = [1, 2, 3, 4, 5, 6].flatMap((n) => [`w${n}`, `o${n}`]);

const start = (): Doc => ({
  cells: {},
  bad: Object.fromEntries(NAMES.map((name) => [name, {}])),
});

const put = (
  doc: WritableSignalStore<Doc>,
  name: string,
  kind: Kind = 'ok',
): void => {
  if (kind === 'bad') {
    doc.bad.update((bad) => ({ ...bad, [name]: { '': 1 } }));
    return;
  }
  const value = kind === 'raw' ? ((() => 1) as unknown as number) : 1;
  doc.cells.update((cells) => ({ ...cells, [name]: value }));
};

const holds = (doc: Doc | undefined, name: string): boolean =>
  !!doc && (name in doc.cells || '' in (doc.bad[name] ?? {}));

const isSync = (m: WorkerEnvelope): m is Sync => m.type === 'store:sync';

const task = () => new Promise<void>((r) => setTimeout(r));

class World {
  private readonly injector = TestBed.inject(Injector);
  private owned = store<Doc>(start(), createStoreContext());
  private host = createWorkerHost({ stores: { room: this.owned } });
  private generation = 0;
  /** What dropped connections had posted and the owner has not met, oldest connection first. */
  private late: Link[] = [];
  private readonly tolds: { told: Told; version: number | null }[] = [];
  private readonly writes = new Map<number, Kind>();
  private readonly thrown: unknown[] = [];
  readonly connections: Connection[] = [];
  readonly worker = connectWorker(() => this.spawn(), {
    injector: this.injector,
  });
  readonly replica = workerStore<Doc>(this.worker, 'room', {
    injector: this.injector,
    defaultValue: start(),
  });

  private spawn() {
    const link = manualLink();
    const c: Connection = { link, attempts: [], posted: [], answered: [] };
    const up = link.client.postMessage;
    link.client.postMessage = (m) => {
      c.attempts.push(m as WorkerEnvelope);
      try {
        up(m);
      } catch (e) {
        this.thrown.push(e);
        throw e;
      }
      c.posted.push(m as WorkerEnvelope);
    };
    const down = link.host.postMessage;
    link.host.postMessage = (m) => {
      down(m);
      c.answered.push(m as WorkerEnvelope);
    };
    this.connections.push(c);
    this.host.connect(link.host);
    return link.client;
  }

  get link(): Link {
    return this.connections[this.connections.length - 1].link;
  }

  /** The versions of the writes posted on the live connection. */
  posted(): number[] {
    const c = this.connections[this.connections.length - 1];
    return c.posted.filter(isSync).map((m) => m.env.version);
  }

  /** The kinds of message posted on the live connection, a write with its version. */
  postedInOrder(): string[] {
    const c = this.connections[this.connections.length - 1];
    return c.posted.map((m) => (isSync(m) ? `write ${m.env.version}` : m.type));
  }

  lateWrites(): number[] {
    return this.late
      .flatMap((l) => l.up.filter(isSync))
      .map((m) => m.env.version);
  }

  /** Delivers the next message of one direction, which must be of `type`. */
  async deliver(
    dir: 'up' | 'down',
    type?: WorkerEnvelope['type'],
  ): Promise<void> {
    if (type) expect(this.link[dir][0]?.type).toBe(type);
    this.link.deliver(dir);
    await task();
  }

  async connect(): Promise<void> {
    await this.deliver('up', 'hello');
    await this.deliver('down', 'ready');
    expect(this.worker.connected()).toBe(true);
  }

  async deliverLate(): Promise<void> {
    this.late[0].deliver('up');
    this.late = this.late.filter((l) => l.up.length > 0);
    await task();
  }

  lose(): void {
    this.late = [];
  }

  /** Connects if need be, then delivers until nothing is in flight. */
  async settle(): Promise<void> {
    await task(); // an edit made in this task is posted first
    for (let guard = 0; guard < 500; guard++) {
      if (!this.worker.connected()) await this.connect();
      else if (this.link.up.length) await this.deliver('up');
      else if (this.link.down.length) await this.deliver('down');
      else if (this.late.length) await this.deliverLate();
      else return;
    }
    throw new Error('it does not settle');
  }

  /** The connection drops and the owner is kept; what was posted can still arrive. */
  drop(): void {
    const { link } = this;
    this.worker.restart();
    expect(this.link).not.toBe(link);
    expect(this.worker.connected()).toBe(false);
    link.up.splice(0, link.up.length, ...link.up.filter(isSync));
    if (link.up.length) this.late.push(link);
  }

  replaceOwner(): void {
    this.owned = store<Doc>(start(), createStoreContext());
    this.host = createWorkerHost({ stores: { room: this.owned } });
    this.generation++;
    this.drop();
    this.lose();
  }

  /** Asks for a checkpoint on the live connection, for no reason. */
  ask(): void {
    this.link.client.postMessage({
      type: 'store:subscribe',
      store: 'room',
      clientId: this.worker.clientId,
    });
  }

  ownerWrites(n: number, kind: Kind = 'ok'): void {
    put(this.owned, `o${n}`, kind);
    this.host.flush();
    if (kind !== 'bad') return;
    const all = this.connections.flatMap((c) => c.answered.filter(isSync));
    const env = all[all.length - 1].env;
    expect(env.version).toBe(n);
    expect(validateEnvelope(env)).toBe('path-empty');
  }

  /** The replica's write `v`, made on the store. */
  edit(v: number, kind: Kind = 'ok'): void {
    this.writes.set(v, kind);
    put(this.replica.store, `w${v}`, kind);
  }

  /** Calls `write()`. `version` names the write its promise is for, or null for no write. */
  write(
    version: number | null,
    recipe: (draft: WritableSignalStore<Doc>) => void,
  ): Told {
    return this.hear(version, this.replica.write(recipe));
  }

  hear(version: number | null, promise: Promise<void>): Told {
    const told: Told = { state: 'pending' };
    this.tolds.push({ told, version });
    promise.then(
      () => (told.state = 'taken'),
      (error) => {
        told.state = this.nameOf(error);
        told.error = error;
      },
    );
    return told;
  }

  /** The replica's write `v`, made by a `write()` whose recipe makes it. */
  commit(v: number, kind: Kind = 'ok'): Told {
    this.writes.set(v, kind);
    return this.write(v, (d) => put(d, `w${v}`, kind));
  }

  private nameOf(error: unknown): string {
    if (error instanceof WorkerWriteRefusedError) return 'refused';
    if (this.thrown.includes(error)) return 'unsent';
    if (error instanceof WorkerCrashedError) {
      if (error.message.includes('answered')) return 'unanswered';
      if (error.message.includes('sent')) return 'unposted';
      if (error.message.includes('not connected')) return 'not connected';
    }
    return error instanceof Error ? error.name : String(error);
  }

  /** The list, as `1 refused`. */
  listed(): string[] {
    return this.replica
      .failedWrites()
      .map(({ version, outcome }) => `${version} ${outcome}`);
  }

  /** Per write, what its maker was told. A store write is taken when nothing else was said. */
  outcomes(): string[] {
    return [...this.writes.keys()]
      .sort((a, b) => a - b)
      .map((v) => {
        const heard = this.tolds.find((t) => t.version === v);
        if (heard) return heard.told.state;
        const entry = this.replica.failedWrites().find((e) => e.version === v);
        if (entry) return entry.outcome;
        return holds(this.owned(), `w${v}`) ? 'taken' : '';
      });
  }

  private setOf(doc: Doc | undefined): string[] {
    return NAMES.filter((name) => holds(doc, name))
      .map((name) =>
        name[0] === 'w'
          ? `a:${name.slice(1)}`
          : `o${this.generation}:${name.slice(1)}`,
      )
      .sort();
  }

  held(): string[] {
    return this.setOf(this.owned());
  }

  shown(): string[] {
    return this.setOf(this.replica.value());
  }

  /** The owner's document and frontier at this moment. */
  derive(): { of: StoreFrontier; doc: Doc } {
    return { of: this.host.frontiers.room(), doc: this.owned() };
  }

  expectSettled(): void {
    expect(this.replica.value()).toEqual(this.owned());
    expect(
      storeFrontierEquals(this.host.frontiers.room(), this.replica.applied()),
    ).toBe(true);
  }

  /** What must be true at the end of every scenario. */
  check(): void {
    for (const c of this.connections) {
      const versions = c.posted.filter(isSync).map((m) => m.env.version);
      expect(versions).toEqual([...new Set(versions)].sort((a, b) => a - b));
    }

    const attempts = this.connections.flatMap((c) => c.attempts.filter(isSync));
    for (const [v, kind] of this.writes) {
      const sent = attempts.filter((m) => m.env.version === v);
      for (const { env } of sent)
        expect(env.ops.some((op) => op.path.includes(`w${v}`))).toBe(true);
      if (kind === 'ok') continue;
      expect(sent.length).toBeGreaterThan(0);
      if (kind === 'bad')
        expect(validateEnvelope(sent[0].env)).toBe('path-empty');
      else expect(() => structuredClone(sent[0])).toThrow();
    }

    const entries = this.replica.failedWrites();
    for (const e of entries) expect(this.nameOf(e.error)).toBe(e.outcome);
    const listed = entries.map((e) => e.version);
    expect(new Set(listed).size).toBe(listed.length);
    for (const { version } of this.tolds)
      if (version !== null) expect(listed).not.toContain(version);
  }
}

const worlds: World[] = [];
/** What was raised out of a microtask, where no scenario could catch it. */
const raised: unknown[] = [];

const world = (): World => {
  const w = new World();
  worlds.push(w);
  return w;
};

/** A world whose replica is live on the owner's document. */
const live = async (): Promise<World> => {
  const w = world();
  await w.settle();
  return w;
};

function scenario(name: string, body: () => Promise<void>): void {
  (RED.has(name) ? it.fails : it)(name, async () => {
    await body();
    expect(worlds.length).toBeGreaterThan(0);
    for (const w of worlds) w.check();
    expect(raised).toEqual([]);
  });
}

beforeEach(() => {
  worlds.length = 0;
  raised.length = 0;
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const real = globalThis.queueMicrotask;
  vi.spyOn(globalThis, 'queueMicrotask').mockImplementation((run) =>
    real(() => {
      try {
        run();
      } catch (e) {
        raised.push(e);
      }
    }),
  );
});

afterEach(() => vi.restoreAllMocks());

const ROOM: Bounds = {
  writes: 2,
  refusable: 1,
  unsendable: 1,
  ownerWrites: 2,
  ownerRefusable: 1,
  derivations: 1,
  drops: 1,
  restarts: 1,
  extraSubscribes: 0,
  reader: false,
  readerDrops: 0,
  late: true,
};

/** Does on the rig what one entry of a script says. */
async function act(w: World, entry: string): Promise<void> {
  const made =
    /^(a|owner) writes (\d+) \((\w+)(?:, (store|write\(\)))?\)$/.exec(entry);
  if (made) {
    const [, who, v, kind, how] = made;
    if (who === 'owner') w.ownerWrites(Number(v), kind as Kind);
    else if (how === 'store') w.edit(Number(v), kind as Kind);
    else w.commit(Number(v), kind as Kind);
    return task();
  }
  switch (entry) {
    case 'settle':
      return w.settle();
    case 'a connects':
      return w.connect();
    case 'the connection of a drops':
      return w.drop();
    case 'the owner is replaced':
      return w.replaceOwner();
    case 'owner takes sub from a':
      return w.deliver('up', 'store:subscribe');
    case 'owner takes late w 1 ok from a':
      expect(w.lateWrites()).toEqual([1]);
      return w.deliverLate();
    case 'what a dropped connection posted from 1 on is lost':
      expect(w.lateWrites()).toEqual([1]);
      return w.lose();
    case 'owner publishes a derivation': {
      // nothing is in flight here, so it would be the next thing to arrive
      expect(w.link.up.length + w.link.down.length).toBe(0);
      const { of, doc } = w.derive();
      if (storeFrontierEquals(of, w.replica.applied()))
        expect(w.replica.value()).toEqual(doc);
      return;
    }
  }
  throw new Error(`no step "${entry}" on the rig`);
}

function run(name: string, script: readonly string[]): void {
  scenario(name, async () => {
    const model = follow(REPAIRED, ROOM, script);
    expect(model.violations).toEqual([]);
    expect(model.settled).toBe(true);

    const w = world();
    for (const entry of script) await act(w, entry);

    expect(w.outcomes()).toEqual(model.end.ledger.map((x) => x.outcome));
    expect(w.held()).toEqual(model.end.owner.held);
    expect(w.shown()).toEqual(model.end.a.shown);
    w.expectSettled();
  });
}

describe('routed write on the real host and replica', () => {
  describe('the scripted runs, against the model', () => {
    run('a write made while down, then `write()` before the checkpoint', [
      'a connects',
      'settle',
      'the connection of a drops',
      'a writes 1 (ok, store)',
      'a connects',
      'a writes 2 (ok, write())',
      'settle',
    ]);

    run('a write made while down, then a store write before the checkpoint', [
      'a connects',
      'settle',
      'the connection of a drops',
      'a writes 1 (ok, store)',
      'a connects',
      'a writes 2 (ok, store)',
      'settle',
    ]);

    run(
      'first boot: one write before the connection, one before the checkpoint',
      [
        'a writes 1 (ok, store)',
        'a connects',
        'a writes 2 (ok, store)',
        'settle',
      ],
    );

    for (const [name, kind] of [
      ['a write the owner refuses, then a good one', 'bad'],
      ['a write the port cannot carry, then a good one', 'raw'],
    ])
      run(name, [
        'a connects',
        'settle',
        `a writes 1 (${kind}, write())`,
        'settle',
        'a writes 2 (ok, write())',
        'settle',
        'owner publishes a derivation',
        'settle',
      ]);

    run('an owner write the replica refuses, then a good one', [
      'a connects',
      'settle',
      'owner writes 1 (bad)',
      'settle',
      'owner writes 2 (ok)',
      'settle',
      'owner publishes a derivation',
      'settle',
    ]);

    run('a store write in flight when the owner is replaced', [
      'a connects',
      'settle',
      'a writes 1 (ok, store)',
      'the owner is replaced',
      'settle',
    ]);

    run(
      'a write that was never posted outlives a disconnect, and one behind a `write()` does not',
      [
        'a connects',
        'a writes 1 (ok, store)',
        'a writes 2 (ok, write())',
        'the connection of a drops',
        'settle',
      ],
    );

    run(
      'a `write()` that was posted when the connection dropped is unanswered',
      [
        'a connects',
        'settle',
        'a writes 1 (ok, write())',
        'the connection of a drops',
        'what a dropped connection posted from 1 on is lost',
        'settle',
      ],
    );

    run(
      'a write that reaches the owner after its connection dropped, behind the new checkpoint',
      [
        'a connects',
        'settle',
        'a writes 1 (ok, store)',
        'the connection of a drops',
        'a connects',
        'owner takes sub from a',
        'owner takes late w 1 ok from a',
        'settle',
        'a writes 2 (ok, store)',
        'settle',
        'owner publishes a derivation',
        'settle',
      ],
    );
  });

  describe('edits on the store, then an empty `write()`', () => {
    scenario(
      'in one task they are one envelope, and the promise hears it is taken',
      async () => {
        const w = await live();
        w.edit(1);
        put(w.replica.store, 'more');
        const told = w.write(1, () => undefined);
        expect(w.posted()).toEqual([1]);
        await w.settle();
        expect(told.state).toBe('taken');
        expect(w.derive().doc.cells).toEqual({ w1: 1, more: 1 });
        expect(w.listed()).toEqual([]);
        w.expectSettled();
      },
    );

    scenario(
      'in one task they are one envelope, and the promise hears it is refused',
      async () => {
        const w = await live();
        put(w.replica.store, 'more');
        w.edit(1, 'bad');
        const told = w.write(1, () => undefined);
        expect(w.posted()).toEqual([1]);
        await w.settle();
        expect(told.state).toBe('refused');
        expect(w.replica.value()).toEqual(start());
        expect(w.listed()).toEqual([]);
        w.expectSettled();
      },
    );

    scenario(
      'in one task they are one envelope, and the promise hears the connection dropped',
      async () => {
        const w = await live();
        w.edit(1);
        put(w.replica.store, 'more');
        const told = w.write(1, () => undefined);
        expect(w.posted()).toEqual([1]);
        w.drop();
        w.lose();
        await w.settle();
        expect(told.state).toBe('unanswered');
        expect(w.replica.value()).toEqual(start());
        expect(w.listed()).toEqual([]);
        w.expectSettled();
      },
    );

    const checkpointBetween = async (kind: Kind) => {
      const w = await live();
      w.ask();
      await w.deliver('up', 'store:subscribe');
      expect(w.link.down.map((m) => m.type)).toEqual(['store:checkpoint']);

      w.edit(1, kind);
      w.link.deliver('down');
      const before = w.postedInOrder();
      const told = w.write(null, () => undefined);
      await task();
      expect(told.state).toBe('taken');
      expect(w.postedInOrder()).toEqual(before);
      expect(w.posted()).toEqual([1]);

      await w.settle();
      expect(told.state).toBe('taken');
      return w;
    };

    scenario(
      'with a checkpoint handled in between they are a store write, and `write()` ships nothing',
      async () => {
        const w = await checkpointBetween('ok');
        expect(w.outcomes()).toEqual(['taken']);
        expect(w.listed()).toEqual([]);
        w.expectSettled();
      },
    );

    scenario(
      'with a checkpoint handled in between a refusal is listed, and the promise is not touched',
      async () => {
        const w = await checkpointBetween('bad');
        expect(w.listed()).toEqual(['1 refused']);
        expect(w.replica.value()).toEqual(start());
        w.expectSettled();
      },
    );
  });

  describe('a `write()` with no live replica behind it', () => {
    scenario(
      'while disconnected it rejects before its recipe runs, and edits on the store stay held',
      async () => {
        const w = await live();
        w.drop();
        w.edit(1);
        const recipe = vi.fn();
        const told = w.write(null, recipe);
        await task();
        expect(told.state).toBe('not connected');
        expect(recipe).not.toHaveBeenCalled();
        expect(w.shown()).toEqual(['a:1']);

        await w.connect();
        await w.deliver('up', 'store:subscribe');
        expect(w.posted()).toEqual([]);
        await w.deliver('down', 'store:checkpoint');
        expect(w.posted()).toEqual([1]);
        await w.settle();
        expect(w.outcomes()).toEqual(['taken']);
        expect(w.listed()).toEqual([]);
        w.expectSettled();
      },
    );

    scenario('after `destroy()` it rejects with an abort error', async () => {
      const w = await live();
      w.replica.destroy();
      const recipe = vi.fn();
      const told = w.write(null, recipe);
      await task();
      expect(told.state).toBe('AbortError');
      expect(recipe).not.toHaveBeenCalled();
      expect(w.posted()).toEqual([]);
    });

    scenario(
      'made while the replica waits for a checkpoint, a drop leaves it unposted',
      async () => {
        const w = world();
        await w.connect();
        const told = w.commit(1);
        await task();
        expect(told.state).toBe('pending');
        expect(w.shown()).toEqual(['a:1']);

        w.drop();
        expect(w.lateWrites()).toEqual([]);
        await task();
        expect(told.state).toBe('unposted');

        await w.settle();
        expect(w.held()).toEqual([]);
        expect(w.shown()).toEqual([]);
        expect(w.connections.flatMap((c) => c.posted.filter(isSync))).toEqual(
          [],
        );
        expect(w.listed()).toEqual([]);
        w.expectSettled();
      },
    );
  });

  describe('the list of failed store writes', () => {
    scenario(
      'a store write the owner refuses is listed as refused, with the reason',
      async () => {
        const w = await live();
        w.edit(1, 'bad');
        await w.settle();
        expect(w.replica.failedWrites()).toHaveLength(1);
        const [entry] = w.replica.failedWrites();
        expect(entry.version).toBe(1);
        expect(entry.outcome).toBe('refused');
        expect(entry.error).toBeInstanceOf(WorkerWriteRefusedError);
        expect((entry.error as WorkerWriteRefusedError).reason).toBe(
          'path-empty',
        );
        expect(w.replica.value()).toEqual(start());
        w.expectSettled();
      },
    );

    scenario(
      'a store write the port cannot carry is listed as unsent, with the error of the port',
      async () => {
        const w = await live();
        w.edit(1, 'raw');
        await w.settle();
        expect(w.replica.failedWrites()).toHaveLength(1);
        const [entry] = w.replica.failedWrites();
        expect(entry.version).toBe(1);
        expect(entry.outcome).toBe('unsent');
        expect((entry.error as Error).name).toBe('DataCloneError');
        expect(w.replica.value()).toEqual(start());
        w.expectSettled();
      },
    );

    const postedOne = async () => {
      const w = await live();
      w.edit(1);
      await task();
      expect(w.posted()).toEqual([1]);
      return w;
    };

    const expectUnanswered = (w: World) => {
      expect(w.listed()).toEqual(['1 unanswered']);
      const [{ error }] = w.replica.failedWrites();
      expect(error).toBeInstanceOf(WorkerCrashedError);
      expect((error as Error).message).toContain('answered');
    };

    scenario(
      'a posted store write is listed as unanswered when the connection drops',
      async () => {
        const w = await postedOne();
        w.drop();
        expectUnanswered(w);
        w.lose();
        await w.settle();
        expectUnanswered(w);
        expect(w.held()).toEqual([]);
        w.expectSettled();
      },
    );

    scenario(
      'a posted store write is listed as unanswered when the app destroys the connection',
      async () => {
        const w = await postedOne();
        w.worker.destroy();
        await task();
        expectUnanswered(w);
      },
    );

    scenario(
      'a drop and then a destroyed connection list a posted store write once',
      async () => {
        const w = await postedOne();
        w.drop();
        expectUnanswered(w);
        const before = w.replica.failedWrites();
        w.edit(2);
        await task();
        w.worker.destroy();
        await task();
        expect(w.replica.failedWrites()).toEqual(before);
        expect(w.shown()).toContain('a:2');
      },
    );

    scenario('destroying the replica lists nothing', async () => {
      const w = await postedOne();
      w.replica.destroy();
      expect(w.listed()).toEqual([]);
      await w.settle();
      w.drop();
      await w.settle();
      expect(w.listed()).toEqual([]);
      // the owner may still take what was posted before
      expect(w.held()).toEqual(['a:1']);
    });

    scenario('entries are oldest first, whatever failed', async () => {
      const w = await live();
      w.edit(1, 'bad');
      await w.settle();
      w.edit(2, 'raw');
      await w.settle();
      w.edit(3);
      await task();
      w.edit(4);
      await task();
      w.drop();
      w.lose();
      await w.settle();
      expect(w.listed()).toEqual([
        '1 refused',
        '2 unsent',
        '3 unanswered',
        '4 unanswered',
      ]);
      w.expectSettled();
    });

    const postMany = async (w: World, n: number) => {
      for (let v = 1; v <= n; v++) {
        w.edit(v);
        await task();
      }
      expect(w.posted()).toHaveLength(n);
      w.drop();
      w.lose();
    };
    const numbers = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, i) => from + i);

    scenario(
      '65 store writes that fail in one step leave 64 entries, and the first is gone',
      async () => {
        const w = await live();
        await postMany(w, 65);
        await w.settle();
        expect(w.replica.failedWrites().map((e) => e.version)).toEqual(
          numbers(2, 65),
        );
      },
    );

    scenario(
      'a full list loses its oldest entry when one more store write fails',
      async () => {
        const w = await live();
        await postMany(w, 64);
        await w.settle();
        expect(w.replica.failedWrites().map((e) => e.version)).toEqual(
          numbers(1, 64),
        );
        w.edit(65, 'raw');
        await w.settle();
        expect(w.replica.failedWrites().map((e) => e.version)).toEqual(
          numbers(2, 65),
        );
        expect(w.listed()[63]).toBe('65 unsent');
      },
    );
  });

  describe('a `write()` whose flush also tells an older store write', () => {
    // a watcher that raises inside the replica's receive leaves the store write stamped and untold
    const twoInOneFlush = async (first: Kind, second: Kind) => {
      const w = await live();
      w.ownerWrites(1);
      w.edit(1, first);
      let armed = false;
      const watch = createWatch(
        () => void w.replica.value(),
        () => {
          if (!armed) return;
          armed = false;
          throw new Error('a watcher raised');
        },
        false,
      );
      watch.run();
      armed = true;
      expect(() => w.link.deliver('down')).toThrow('a watcher raised');
      watch.destroy();
      expect(w.posted()).toEqual([]);

      const told = w.commit(2, second);
      const posted = w.posted();
      await w.settle();
      w.expectSettled();
      return { w, told, posted };
    };

    scenario(
      'both are taken, and the promise is for the last one',
      async () => {
        const { w, told, posted } = await twoInOneFlush('ok', 'ok');
        expect(posted).toEqual([1, 2]);
        expect(told.state).toBe('taken');
        expect(w.outcomes()).toEqual(['taken', 'taken']);
        expect(w.listed()).toEqual([]);
      },
    );

    scenario(
      'the older one is refused: it is listed, and the promise resolves',
      async () => {
        const { w, told, posted } = await twoInOneFlush('bad', 'ok');
        expect(posted).toEqual([1, 2]);
        expect(told.state).toBe('taken');
        expect(w.listed()).toEqual(['1 refused']);
      },
    );

    scenario(
      'the older one cannot be sent: it is listed, and the promise resolves',
      async () => {
        const { w, told, posted } = await twoInOneFlush('raw', 'ok');
        expect(posted).toEqual([2]);
        expect(told.state).toBe('taken');
        expect(w.listed()).toEqual(['1 unsent']);
      },
    );

    scenario(
      'the last one cannot be sent: the promise rejects, and nothing is listed',
      async () => {
        const { w, told, posted } = await twoInOneFlush('ok', 'raw');
        expect(posted).toEqual([1]);
        expect(told.state).toBe('unsent');
        expect(w.outcomes()).toEqual(['taken', 'unsent']);
        expect(w.listed()).toEqual([]);
      },
    );
  });

  scenario(
    'code that hears of a failed write and calls `write()` does not overtake a held one',
    async () => {
      const w = world();
      await w.connect();
      w.edit(1, 'raw');
      await task();
      w.edit(2);
      await task();

      let told: Told | undefined;
      const reader = createWatch(
        () => {
          if (w.replica.failedWrites().length > 0) told ??= w.commit(3);
        },
        (watch) => queueMicrotask(() => watch.run()),
        true,
      );
      reader.run();

      await w.deliver('up', 'store:subscribe');
      await w.deliver('down', 'store:checkpoint');
      expect(w.listed()).toEqual(['1 unsent']);
      expect(told?.state).toBe('pending');
      const joined = ['hello', 'store:subscribe'];
      expect(w.postedInOrder()).toEqual([
        ...joined,
        'write 2',
        'store:subscribe',
      ]);

      await w.settle();
      reader.destroy();
      expect(w.postedInOrder()).toEqual([
        ...joined,
        'write 2',
        'store:subscribe',
        'write 3',
      ]);
      expect(w.outcomes()).toEqual(['unsent', 'taken', 'taken']);
      expect(w.held()).toEqual(['a:2', 'a:3']);
      w.expectSettled();
    },
  );

  describe('a recipe that changes the connection', () => {
    scenario(
      'one that restarts the worker rejects as not connected, and its edit is a held store write',
      async () => {
        const w = await live();
        const told = w.write(null, () => {
          w.edit(1);
          w.drop();
        });
        await task();
        expect(told.state).toBe('not connected');
        expect(w.shown()).toEqual(['a:1']);
        expect(w.lateWrites()).toEqual([]);

        await w.connect();
        await w.deliver('up', 'store:subscribe');
        expect(w.posted()).toEqual([]);
        await w.deliver('down', 'store:checkpoint');
        expect(w.posted()).toEqual([1]);
        await w.settle();
        expect(w.outcomes()).toEqual(['taken']);
        expect(w.listed()).toEqual([]);
        w.expectSettled();
      },
    );

    scenario(
      'one that destroys the replica rejects with an abort error',
      async () => {
        const w = await live();
        const told = w.write(null, (d) => {
          put(d, 'w1');
          w.replica.destroy();
        });
        await task();
        expect(told.state).toBe('AbortError');
        expect(w.listed()).toEqual([]);
      },
    );

    const nested = async (inner: Kind) => {
      const w = await live();
      let joined: Promise<void> | undefined;
      let shownInside: string[] = [];
      let postedInside: number[] = [];
      const outer = w.replica.write((d) => {
        put(d, 'more');
        joined = w.replica.write(() => w.edit(1, inner));
        shownInside = w.shown();
        postedInside = w.posted();
      });
      const outerTold = w.hear(1, outer);
      const innerTold = w.hear(1, joined as Promise<void>);
      expect(joined).toBe(outer);
      expect(shownInside).toEqual(['a:1']);
      expect(postedInside).toEqual([]);
      expect(w.posted()).toEqual([1]);
      await task();
      // the owner has seen nothing yet
      expect([outerTold.state, innerTold.state]).toEqual([
        'pending',
        'pending',
      ]);
      await w.settle();
      expect(w.posted()).toEqual([1]);
      expect(w.listed()).toEqual([]);
      w.expectSettled();
      return { w, told: [outerTold.state, innerTold.state] };
    };

    scenario(
      'one that calls `write()` joins it: one envelope, one promise, taken',
      async () => {
        const { w, told } = await nested('ok');
        expect(told).toEqual(['taken', 'taken']);
        expect(w.derive().doc.cells).toEqual({ w1: 1, more: 1 });
      },
    );

    scenario(
      'one that calls `write()` joins it: one envelope, one promise, refused for both callers',
      async () => {
        const { w, told } = await nested('bad');
        expect(told).toEqual(['refused', 'refused']);
        expect(w.replica.value()).toEqual(start());
      },
    );

    scenario(
      'one that throws after a `write()` joined it: the joined caller hears what was thrown',
      async () => {
        const w = await live();
        const thrown = new Error('recipe raised');
        let joined: Promise<void> | undefined;
        expect(() =>
          w.replica.write((d) => {
            put(d, 'w1');
            joined = w.replica.write(() => undefined);
            throw thrown;
          }),
        ).toThrow(thrown);
        const told = w.hear(null, joined as Promise<void>);
        await task();
        expect(told.error).toBe(thrown);
        // the edit is taken back, and nothing is sent
        expect(w.replica.value()).toEqual(start());
        await w.settle();
        expect(w.posted()).toEqual([]);
        expect(w.listed()).toEqual([]);
        w.expectSettled();
      },
    );
  });

  describe('`applied` and a checkpoint', () => {
    scenario(
      'after a refused write and one more checkpoint it is the frontier of what is shown',
      async () => {
        const w = await live();
        w.edit(1, 'bad');
        await w.settle();
        w.ask();
        await w.settle();
        expect(w.replica.applied()).toEqual(w.derive().of);
        w.expectSettled();
      },
    );

    scenario(
      'it is unknown from a refusal to the checkpoint that follows',
      async () => {
        const w = await live();
        w.edit(1, 'bad');
        await task();
        await w.deliver('up', 'store:sync');
        while (w.link.down.length) await w.deliver('down');
        expect(w.replica.applied().instance).toBe('');
        await w.deliver('up', 'store:subscribe');
        expect(w.replica.applied().instance).toBe('');
        await w.deliver('down', 'store:checkpoint');
        w.expectSettled();
      },
    );

    scenario(
      'it is unknown from a version gap to the checkpoint that follows',
      async () => {
        const w = await live();
        w.ownerWrites(1);
        await w.settle();
        w.ownerWrites(2);
        w.ownerWrites(3);
        expect(w.link.down.shift()?.type).toBe('store:sync');
        await w.deliver('down', 'store:sync');
        expect(w.replica.applied().instance).toBe('');
        await w.deliver('up', 'store:subscribe');
        await w.deliver('down', 'store:checkpoint');
        expect(w.shown()).toEqual(['o0:1', 'o0:2', 'o0:3']);
        w.expectSettled();
      },
    );

    scenario(
      'it is unknown from a drop to the checkpoint that follows',
      async () => {
        const w = await live();
        w.ownerWrites(1);
        await w.settle();
        w.drop();
        expect(w.replica.applied().instance).toBe('');
        await w.connect();
        await w.deliver('up', 'store:subscribe');
        expect(w.replica.applied().instance).toBe('');
        await w.deliver('down', 'store:checkpoint');
        w.expectSettled();
      },
    );
  });

  describe('what single faults planted in the change showed nothing was holding', () => {
    scenario(
      'a second refusal while the replica waits does not ask for another checkpoint',
      async () => {
        const w = await live();
        for (const v of [1, 2]) {
          w.edit(v, 'bad');
          await task();
        }
        await w.settle();
        expect(w.postedInOrder()).toEqual([
          'hello',
          'store:subscribe',
          'write 1',
          'write 2',
          'store:subscribe',
        ]);
        expect(w.listed()).toEqual(['1 refused', '2 refused']);
        w.expectSettled();
      },
    );

    scenario(
      '`applied` stays unknown when a write is made while the replica waits for a checkpoint',
      async () => {
        const w = world();
        await w.connect();
        w.edit(1);
        await task();
        expect(w.shown()).toEqual(['a:1']);
        expect(w.replica.applied()).toEqual(UNKNOWN_FRONTIER);
        await w.settle();
        w.expectSettled();
      },
    );

    scenario(
      'nothing but its own answer settles a write: not a relay, not a checkpoint, not the answer to a later one',
      async () => {
        const w = await live();
        const one = w.commit(1);
        const two = w.commit(2);
        w.ask();
        while (w.link.up.length) await w.deliver('up');
        const { down } = w.link;
        const answers = down.filter((m) => m.type === 'store:answer');
        expect(answers).toHaveLength(2);
        // no real port does this: the answers come last, the later one first
        const rest = down.filter((m) => m.type !== 'store:answer');
        expect(rest.map((m) => m.type)).toEqual([
          'store:sync',
          'store:sync',
          'store:checkpoint',
        ]);
        down.splice(0, down.length, ...rest, answers[1], answers[0]);
        for (const _ of rest) await w.deliver('down');
        expect([one.state, two.state]).toEqual(['pending', 'pending']);
        await w.deliver('down', 'store:answer');
        expect([one.state, two.state]).toEqual(['pending', 'taken']);
        await w.deliver('down', 'store:answer');
        expect([one.state, two.state]).toEqual(['taken', 'taken']);
      },
    );

    scenario(
      'after a `write()` that went well, a store write that cannot be sent is listed',
      async () => {
        const w = await live();
        const told = w.commit(1);
        await w.settle();
        expect(told.state).toBe('taken');
        w.edit(2, 'raw');
        await w.settle();
        expect(w.listed()).toEqual(['2 unsent']);
        w.expectSettled();
      },
    );

    scenario(
      'a `write()` that fails leaves the list as it was, the same object',
      async () => {
        const w = await live();
        const before = w.replica.failedWrites();
        const told = [w.commit(1, 'bad')];
        await w.settle();
        told.push(w.commit(2, 'raw'));
        await w.settle();
        told.push(w.commit(3));
        w.drop();
        w.lose();
        await w.settle();
        expect(told.map((t) => t.state)).toEqual([
          'refused',
          'unsent',
          'unanswered',
        ]);
        expect(w.replica.failedWrites()).toBe(before);
      },
    );

    scenario(
      'a destroyed replica keeps its state when the connection drops',
      async () => {
        const w = await live();
        w.edit(1);
        await task();
        w.replica.destroy();
        const seen = () => ({
          value: w.replica.value(),
          applied: w.replica.applied(),
          status: w.replica.status(),
          failed: w.replica.failedWrites(),
        });
        const before = seen();
        expect(before.applied.instance).not.toBe('');
        w.drop();
        w.lose();
        await w.settle();
        expect(seen()).toEqual(before);
      },
    );

    scenario(
      'after a recipe that throws, the next `write()` is a write of its own, and no promise is left rejected',
      async () => {
        const unheard: unknown[] = [];
        const hear = (e: unknown) => void unheard.push(e);
        const node = (
          globalThis as unknown as {
            process: {
              on(event: string, f: (e: unknown) => void): void;
              off(event: string, f: (e: unknown) => void): void;
            };
          }
        ).process;
        node.on('unhandledRejection', hear);
        try {
          const w = await live();
          // a call that was joined, so that nothing of it is left for the one that throws
          const first = w.write(1, () => {
            w.edit(1);
            void w.replica.write(() => undefined);
          });
          await w.settle();
          expect(first.state).toBe('taken');

          const thrown = new Error('recipe raised');
          expect(() =>
            w.replica.write((d) => {
              put(d, 'thrown');
              throw thrown;
            }),
          ).toThrow(thrown);
          await task();
          expect(w.posted()).toEqual([1]);

          const next = w.commit(2);
          expect(w.posted()).toEqual([1, 2]);
          await w.settle();
          expect(next.state).toBe('taken');
          expect(w.outcomes()).toEqual(['taken', 'taken']);
          expect(unheard).toEqual([]);
          w.expectSettled();
        } finally {
          node.off('unhandledRejection', hear);
        }
      },
    );

    /** A store write left stamped and untold (see `twoInOneFlush`), then a flush that raises. */
    const flushRaises = async (
      first: Kind,
      call: (w: World, recipe: () => void) => void,
    ) => {
      const w = await live();
      w.ownerWrites(1);
      w.edit(1, first);
      let armed = false;
      const watch = createWatch(
        () => void w.replica.value(),
        () => {
          if (!armed) return;
          armed = false;
          throw new Error('a watcher raised');
        },
        false,
      );
      watch.run();
      armed = true;
      expect(() => w.link.deliver('down')).toThrow('a watcher raised');
      watch.destroy();
      expect(w.posted()).toEqual([]);

      let raises = false;
      const thrown = new Error('a getter raised');
      const cell = {
        get v() {
          if (raises) {
            raises = false;
            throw thrown;
          }
          return 1;
        },
      };
      expect(() =>
        call(w, () => {
          w.replica.store.cells.update((c) => ({
            ...c,
            w2: cell as unknown as number,
          }));
          raises = true;
        }),
      ).toThrow(thrown);
      expect(raises).toBe(false);
      return { w, thrown };
    };

    scenario(
      'when the flush of a `write()` raises, a failed send it already met is listed and the replica rehydrates',
      async () => {
        const { w } = await flushRaises('raw', (x, recipe) => {
          void x.replica.write(recipe);
        });
        expect(w.listed()).toEqual(['1 unsent']);
        expect(w.replica.applied()).toEqual(UNKNOWN_FRONTIER);
        await w.settle();
        w.expectSettled();
      },
    );

    scenario(
      'when the flush of a `write()` raises, a caller that joined it hears what was raised',
      async () => {
        let joined: Promise<void> | undefined;
        const { w, thrown } = await flushRaises('ok', (x, recipe) => {
          void x.replica.write(() => {
            recipe();
            joined = x.replica.write(() => undefined);
          });
        });
        const told = w.hear(null, joined as Promise<void>);
        await task();
        expect(told.error).toBe(thrown);
        // what the raise left of the edit is the store's concern, not this scenario's
      },
    );

    // a nested call passes the same checks as any call before it joins
    scenario(
      'a `write()` called in a recipe that dropped the connection rejects and does not run its recipe',
      async () => {
        const w = await live();
        const inner = vi.fn();
        let nested: Promise<void> | undefined;
        const outer = w.write(null, () => {
          w.edit(1);
          w.drop();
          nested = w.replica.write(inner);
        });
        const told = w.hear(null, nested as Promise<void>);
        await task();
        expect(inner).not.toHaveBeenCalled();
        expect([outer.state, told.state]).toEqual([
          'not connected',
          'not connected',
        ]);
        await w.settle();
        expect(w.outcomes()).toEqual(['taken']);
        w.expectSettled();
      },
    );
  });
});
