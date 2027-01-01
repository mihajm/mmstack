import {
  computed,
  Injector,
  signal,
  untracked,
  type ResourceStatus,
  type WritableSignal,
} from '@angular/core';
import { TestBed } from '@angular/core/testing';
import {
  createWorkerHost,
  storeFrontierEquals,
  type StoreFrontier,
} from '@mmstack/worker/host';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { manualLink } from '../testing/harness';
import { connectWorker, type WorkerRef } from './connect-worker';
import { workerStore, type WorkerStoreRef } from './worker-store';

// Random histories on the real host and the real replicas. Each port keeps its order; nothing is
// promised between two ports, not even between the old and the new one of one client. Values that
// cannot be sent, restarts, hang-ups, late joins and clocks that disagree. At rest every replica
// shows what the owner shows, and no owner write is ever undone by the host itself.

const SEEDS = 300;

type Rows = Record<string, unknown>;
type Doc = { cells: Rows; list: unknown[]; n: number };
type Line = ReturnType<typeof manualLink>;
type View = { cells: Rows; of: StoreFrontier };

const mulberry32 = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const microtasks = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
};

const attempt = (run: () => void): void => {
  try {
    run();
  } catch {
    // the port's error handling would see it; what counts here is where everybody ends
  }
};

const isRecord = (value: unknown): value is Rows =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const mapRecord = (
  record: Rows,
  to: (value: unknown) => unknown,
  keys = Object.keys(record),
): Rows => Object.fromEntries(keys.map((key) => [key, to(record[key])]));

const sorted = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(sorted);
  if (!isRecord(value)) return value;
  return mapRecord(value, sorted, Object.keys(value).sort());
};

const text = (value: unknown): string =>
  JSON.stringify(sorted(value), (_, v) =>
    typeof v === 'function' ? '<fn>' : v,
  ) ?? 'undefined';

/** The same without the functions: what an owner writes to mend its document. */
const mended = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(mended);
  if (!isRecord(value)) return value;
  const kept = Object.keys(value).filter((k) => typeof value[k] !== 'function');
  return mapRecord(value, mended, kept);
};

type Client = {
  readonly id: number;
  readonly worker: WorkerRef;
  readonly lines: Line[];
  readonly hangUp: () => void;
  isGone: boolean;
};

const lastOf = (c: Client): Line => c.lines[c.lines.length - 1];

function connectTo(host: ReturnType<typeof createWorkerHost>, id: number) {
  const lines: Line[] = [];
  const hangUps: (() => void)[] = [];
  const worker = connectWorker(
    () => {
      const line = manualLink();
      lines.push(line);
      hangUps.push(host.connect(line.host));
      return line.client;
    },
    { injector: TestBed.inject(Injector), onError: () => undefined },
  );
  const client: Client = {
    id,
    worker,
    lines,
    hangUp: () => hangUps[hangUps.length - 1](),
    isGone: false,
  };
  return client;
}

/** Runs `history` for every seed, and names the shortest failing one. */
async function overSeeds(
  history: (seed: number, log: string[]) => Promise<void>,
): Promise<void> {
  const failed: string[] = [];
  for (let seed = 1; seed <= SEEDS; seed++) {
    TestBed.resetTestingModule();
    const log: string[] = [];
    try {
      await history(seed, log);
    } catch (error) {
      failed.push(
        `seed ${seed}: ${(error as Error).message}\n${log.join('\n')}`,
      );
    }
  }
  if (failed.length === 0) return;
  const [shortest] = failed.sort((a, b) => a.length - b.length);
  throw new Error(`${failed.length} of ${SEEDS} failed\n${shortest}`);
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const later = globalThis.queueMicrotask;
  vi.stubGlobal('queueMicrotask', (run: () => void) =>
    later(() => attempt(run)),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function documentHistory(
  seed: number,
  log: string[],
  hasFunctions: boolean,
): Promise<void> {
  const random = mulberry32(seed);
  const pick = <T>(of: readonly T[]): T => of[Math.floor(random() * of.length)];
  const skew = [0, -40, 60, 5, 0, 20, -5];
  let time = 1_000_000;
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => time);
  const as = (who: number, run: () => void): void => {
    const real = time;
    time = real + skew[who];
    try {
      run();
    } finally {
      time = real + Math.floor(random() * 4);
    }
  };

  const docs: Record<string, WritableSignal<Doc>> = {
    room: signal<Doc>({ cells: {}, list: [], n: 0 }),
    other: signal<Doc>({ cells: {}, list: [], n: 0 }),
  };
  const keys = Object.keys(docs);
  const { room } = docs;
  const host = createWorkerHost({
    stores: docs,
    published: {
      view: ({ frontiers }) =>
        computed(() => ({ cells: room().cells, of: frontiers['room']() })),
    },
  });

  type Joined = Client & {
    readonly replicas: Record<string, WorkerStoreRef<Doc>>;
    readonly view: WorkerStoreRef<View>;
  };
  const clients: Joined[] = [];
  const join = (): void => {
    const injector = TestBed.inject(Injector);
    const client = connectTo(host, clients.length + 1);
    clients.push(
      Object.assign(client, {
        replicas: Object.fromEntries(
          keys.map((key) => [
            key,
            workerStore<Doc>(client.worker, key, { injector }),
          ]),
        ),
        view: workerStore<View>(client.worker, 'view', { injector }),
      }),
    );
  };
  const present = () => clients.filter((c) => !c.isGone);

  let last = 0;
  const edit = (canBeBad: boolean) => {
    const key = pick(['a', 'b']);
    const value = (): unknown =>
      canBeBad && random() < 0.35 ? { f: () => 1, v: ++last } : ++last;
    const cell = (to: (was: unknown) => unknown) => (d: Doc) => ({
      ...d,
      cells: { ...d.cells, [key]: to(d.cells[key]) },
    });
    const change = ((): ((d: Doc) => Doc) => {
      switch (Math.floor(random() * 7)) {
        case 0: {
          const x = value();
          return cell(() => x);
        }
        case 1: {
          const x = { p: value(), q: value() };
          return cell(() => x);
        }
        case 2:
        case 3: {
          const field = pick(['p', 'q']);
          const x = value();
          return cell((was) => ({
            ...(isRecord(was) && !('f' in was) ? was : {}),
            [field]: x,
          }));
        }
        case 4:
          return (d) => ({
            ...d,
            cells: mapRecord(
              d.cells,
              (v) => v,
              Object.keys(d.cells).filter((k) => k !== key),
            ),
          });
        case 5: {
          const x = value();
          return (d) => ({ ...d, list: [...d.list.slice(-2), x] });
        }
        default: {
          const n = ++last;
          return (d) => ({ ...d, n });
        }
      }
    })();
    return change;
  };

  /** The owner saw all it holds, so what it writes is what it shows, whatever the host does next. */
  const holdsStill = (key: string, run: () => void, expected: string): void => {
    attempt(run);
    const now = text(docs[key]());
    if (now !== expected)
      throw new Error(`the host moved '${key}': ${expected} became ${now}`);
  };

  const deliver = (c: Joined, dir: 'up' | 'down'): boolean => {
    const late = c.lines.find((l) => l.up.length > 0 && random() < 0.5);
    const line = (dir === 'up' && late) || lastOf(c);
    if (line[dir].length === 0) return false;
    log.push(`${dir} ${c.id}.${c.lines.indexOf(line)} ${line[dir][0].type}`);
    as(dir === 'up' ? 0 : c.id, () => attempt(() => line.deliver(dir)));
    return true;
  };

  const step = (): void => {
    const roll = random();
    const c = pick(present());
    const key = random() < 0.75 ? 'room' : 'other';
    const doc = docs[key];
    if (roll < 0.17) {
      const change = edit(hasFunctions);
      const isOverride = roll > 0.14;
      as(0, () => {
        attempt(() => host.flush());
        const next = change(doc());
        log.push(`${isOverride ? 'override' : 'owner'} ${key} ${text(next)}`);
        if (isOverride)
          holdsStill(
            key,
            () => host.override(key, () => doc.set(next)),
            text(next),
          );
        else {
          doc.set(next);
          if (random() < 0.6) holdsStill(key, () => host.flush(), text(next));
        }
      });
    } else if (roll < 0.38) {
      const replica = c.replicas[key];
      if (replica.value() === undefined) return;
      const change = edit(false);
      log.push(`client ${c.id} ${key} ${text(change(replica.value() as Doc))}`);
      as(c.id, () => {
        if (roll < 0.3) replica.store.update(change);
        else replica.write((d) => d.update(change)).catch(() => undefined);
      });
    } else if (roll < 0.41) {
      if (clients.length === 6) return;
      log.push('join');
      join();
    } else if (roll < 0.43) {
      if (present().length === 1) return;
      log.push(`leave ${c.id}`);
      c.isGone = true;
      if (random() < 0.5) c.replicas['room'].destroy();
      c.worker.destroy();
    } else if (roll < 0.46) {
      log.push(`restart ${c.id}`);
      if (random() < 0.5) c.hangUp();
      c.worker.restart();
    } else {
      const count = 1 + Math.floor(random() * 4);
      for (let i = 0; i < count; i++)
        deliver(pick(present()), pick(['up', 'down'] as const));
    }
  };

  const settle = async (): Promise<void> => {
    for (let guard = 0; guard < 3000; guard++) {
      await microtasks();
      for (const c of present())
        for (const dir of ['up', 'down'] as const) deliver(c, dir);
      await microtasks();
      if (present().some((c) => c.lines.some((l) => l.up.length > 0))) continue;
      if (present().some((c) => lastOf(c).down.length > 0)) continue;
      const down = present().filter((c) => !c.worker.connected());
      if (down.length === 0) return;
      for (const c of down) c.worker.restart();
    }
    throw new Error('messages keep coming');
  };

  join();
  join();
  try {
    for (let i = 0; i < 60; i++) {
      step();
      if (random() < 0.5) await microtasks();
    }
    log.push('mend');
    for (const key of keys) {
      const next = mended(docs[key]()) as Doc;
      if (text(next) === text(docs[key]())) continue;
      docs[key].set(next);
      holdsStill(key, () => host.flush(), text(next));
    }
    await settle();
    for (const c of present()) {
      for (const key of keys) {
        const replica = c.replicas[key];
        const where = `client ${c.id}, ${key}`;
        expect(replica.status(), where).toBe('resolved');
        expect(replica.heldWrites(), where).toBe(0);
        expect(replica.value(), where).toEqual(docs[key]());
        expect(
          storeFrontierEquals(host.frontiers[key](), replica.applied()),
          where,
        ).toBe(true);
      }
      expect(c.view.status()).toBe('resolved');
      expect(c.view.value()?.cells).toEqual(room().cells);
      expect(c.view.value()?.of).toEqual(c.replicas['room'].applied());
    }
  } finally {
    for (const c of clients) c.worker.destroy();
    host.dispose();
    clock.mockRestore();
  }
}

describe('documents, at rest', () => {
  it.each([
    ['plain values', false],
    ['values that cannot be sent among them', true],
  ])(
    'every replica shows what the owner shows: %s',
    (_, hasFunctions) =>
      overSeeds((seed, log) => documentHistory(seed, log, hasFunctions)),
    120_000,
  );
});

async function statusHistory(
  seed: number,
  log: string[],
  kind: 'plain' | 'raising' | 'unsendable',
): Promise<void> {
  const random = mulberry32(seed);
  const pick = <T>(of: readonly T[]): T => of[Math.floor(random() * of.length)];
  const value = signal<unknown>({ v: 0 });
  const status = signal<ResourceStatus>('loading');
  const error = signal<Error | undefined>(undefined);
  const host = createWorkerHost({
    published: {
      view: Object.assign(
        computed(() => {
          if (kind === 'raising' && status() === 'error') throw error();
          return value();
        }),
        { status, error },
      ),
    },
  });
  const clients: (Client & { readonly view: WorkerStoreRef<object> })[] = [];
  const join = (): void => {
    const client = connectTo(host, clients.length);
    const injector = TestBed.inject(Injector);
    const view = workerStore<object>(client.worker, 'view', { injector });
    clients.push(Object.assign(client, { view }));
  };

  const settledValues = new Set<string>();
  const isSettled = () =>
    ['resolved', 'idle', 'local'].includes(untracked(status));
  const note = (): void => {
    if (isSettled()) settledValues.add(text(value()));
  };

  let last = 0;
  const setStatus = (next: ResourceStatus): void => {
    if (next === 'error') error.set(new Error(`failure ${++last}`));
    status.set(next);
    log.push(`status ${next}`);
  };
  const setValue = (): void => {
    const next = pick([undefined, { v: ++last }, { v: last, w: 1 }]);
    const isBad = kind === 'unsendable' && random() < 0.3;
    value.set(isBad ? { v: { f: () => 1 } } : next);
    log.push(`value ${text(value())}`);
  };

  const deliver = (c: (typeof clients)[number], dir: 'up' | 'down') => {
    const line = lastOf(c);
    if (line[dir].length === 0) return false;
    log.push(`${dir} ${c.id} ${line[dir][0].type}`);
    attempt(() => line.deliver(dir));
    const { view } = c;
    const shown = `${view.status()} ${text(view.value())} ${view.error()}`;
    if (view.status() === 'resolved' && !settledValues.has(text(view.value())))
      throw new Error(`client ${c.id} takes a value for settled: ${shown}`);
    if ((view.status() === 'error') !== (view.error() !== undefined))
      throw new Error(`client ${c.id} has an error apart: ${shown}`);
    return true;
  };

  join();
  join();
  const states = [
    'loading',
    'reloading',
    'resolved',
    'resolved',
    'error',
    'idle',
    'local',
  ] as const;
  try {
    for (let i = 0; i < 40; i++) {
      const roll = random();
      if (roll < 0.35) {
        const steps = [() => setStatus(pick(states)), setValue];
        if (random() < 0.5) steps.reverse();
        for (const run of random() < 0.3 ? steps.slice(1) : steps) run();
        if (random() < 0.3) setStatus(pick(states));
        note();
        if (random() < 0.3) attempt(() => host.flush());
      } else if (roll < 0.4 && clients.length < 4) join();
      else
        for (let n = 0; n < 3; n++)
          deliver(pick(clients), pick(['up', 'down'] as const));
      if (random() < 0.5) await microtasks();
    }
    if (text(value()).includes('<fn>')) value.set({ v: -1 });
    if (random() < 0.5) setStatus('resolved');
    note();
    log.push('end');
    for (let guard = 0; ; guard++) {
      if (guard > 500) throw new Error('messages keep coming');
      await microtasks();
      const moved = clients.filter((c) =>
        [deliver(c, 'up'), deliver(c, 'down')].includes(true),
      );
      await microtasks();
      const waits = clients.some(
        (c) => lastOf(c).up.length + lastOf(c).down.length > 0,
      );
      if (moved.length === 0 && !waits) break;
    }
    for (const { id, view } of clients) {
      const where = `client ${id}, source ${status()}`;
      if (status() === 'error') {
        expect((view.error() as Error)?.message, where).toBe(error()?.message);
        continue;
      }
      expect(view.error(), where).toBeUndefined();
      expect(view.isLoading(), where).toBe(!isSettled());
      expect(text(view.value()), where).toBe(text(value()));
    }
  } finally {
    for (const c of clients) c.worker.destroy();
    host.dispose();
  }
}

describe('a published status', () => {
  it.each(['plain', 'raising', 'unsendable'] as const)(
    'never calls a value settled that is not, and ends as the source: %s',
    (kind) => overSeeds((seed, log) => statusHistory(seed, log, kind)),
    120_000,
  );
});
