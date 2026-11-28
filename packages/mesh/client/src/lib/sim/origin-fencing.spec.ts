import { TestBed } from '@angular/core/testing';
import { createRelay, type SeqEnvelope } from '@mmstack/mesh-protocol';
import {
  store,
  tabSync,
  type JournalStore,
  type OpEnvelope,
  type TabSyncBus,
} from '@mmstack/primitives/core';
import { vi } from 'vitest';
import { meshSync, type MeshSyncOptions } from '../mesh-sync';
import { mapJournalStore } from '../testing/journal-kv';
import { directTransport, type MeshTransportFactory } from '../transport';

/**
 * Origin fencing: a dot is `(origin, hlc)`, so convergence stands on every replica minting
 * on an origin nobody else uses. These tests pin the two boundary cases: tabs (each tab is
 * its own replica → its own origin) and cloned persisted storage (the classic dot-reuse
 * killer). An outbox's origin belongs to its journal, so the clones of one outbox are one
 * writer: the relay fences them by displacement and by admitting each version once.
 */

type State = { title: string; n: number };
const initial = (): State => ({ title: 'init', n: 0 });

/** A synchronous cross-tab bus network shaped like `TabSyncBus`, recording all traffic. */
class FakeBusNet {
  readonly buses = new Set<FakeBus>();
  readonly posted: unknown[] = [];
  broadcast(from: FakeBus, id: string, value: unknown): void {
    this.posted.push(value);
    for (const b of this.buses) if (b !== from) b.deliver(id, value);
  }
}
class FakeBus implements TabSyncBus {
  private readonly listeners = new Map<string, Set<(v: unknown) => void>>();
  constructor(private readonly net: FakeBusNet) {
    net.buses.add(this);
  }
  subscribe<T>(id: string, listener: (data: T) => void) {
    let set = this.listeners.get(id);
    if (!set) this.listeners.set(id, (set = new Set()));
    const wrapped = (v: unknown) => listener(v as T);
    set.add(wrapped);
    return {
      unsub: () => set?.delete(wrapped),
      post: (v: T) => this.net.broadcast(this, id, v),
    };
  }
  deliver(id: string, value: unknown): void {
    for (const l of [...(this.listeners.get(id) ?? [])]) l(value);
  }
}

function memStore(): { store: JournalStore; backing: Map<string, unknown> } {
  const backing = new Map<string, unknown>();
  return { backing, store: mapJournalStore(backing) };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 24; i++) {
    await Promise.resolve();
    vi.advanceTimersByTime(50);
    TestBed.tick();
  }
}

const deadTransport: MeshTransportFactory = () => ({
  send: () => undefined,
  onMessage: () => () => undefined,
  onClose: () => () => undefined,
  close: () => undefined,
});

/**
 * What a tab that wrote `n = 42` offline and never reached the room leaves on its disk: a stored
 * journal with its origin and one pending write. Returned as two byte clones of that disk.
 */
async function clonedOfflineJournal(): Promise<
  [ReturnType<typeof memStore>, ReturnType<typeof memStore>, string]
> {
  const disk = memStore();
  const t = TestBed.runInInjectionContext(() => {
    const s = store<State>(initial());
    const mesh = meshSync(s, {
      room: 'clone',
      writer: 'wa',
      transport: deadTransport,
      outbox: { key: 'k', store: disk.store, crossTab: 'off' },
    });
    return { s, mesh };
  });
  await settle();
  t.s.n.set(42);
  await settle();
  const origin = t.mesh.origin();
  t.mesh.close();
  await settle();
  if (!origin) throw new Error('the offline tab never stored its origin');
  const clone = () => {
    const c = memStore();
    for (const [k, v] of disk.backing) c.backing.set(k, structuredClone(v));
    return c;
  };
  return [clone(), clone(), origin];
}

describe('origin fencing', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
  });
  afterEach(() => vi.useRealTimers());

  it('two tabs under store-mode tabSync mint DISTINCT origins (each replica is its own origin)', async () => {
    const net = new FakeBusNet();
    const t1 = TestBed.runInInjectionContext(() => {
      const s = store<State>(initial());
      tabSync(s, { id: 'doc', bus: new FakeBus(net) });
      return s;
    });
    const t2 = TestBed.runInInjectionContext(() => {
      const s = store<State>(initial());
      tabSync(s, { id: 'doc', bus: new FakeBus(net) });
      return s;
    });
    await settle();

    t1.title.set('from-tab-1');
    await settle();
    t2.n.set(7);
    await settle();

    const envOrigins = new Set(
      net.posted
        .filter(
          (m): m is { t: 'env'; env: OpEnvelope } =>
            typeof m === 'object' &&
            m !== null &&
            (m as { t?: string }).t === 'env',
        )
        .map((m) => m.env.origin),
    );
    expect(envOrigins.size).toBe(2); // both tabs wrote, each on its own origin
    expect(t1()).toEqual({ title: 'from-tab-1', n: 7 });
    expect(t2()).toEqual(t1());
  });

  it('a cloned outbox restores as identical duplicates: the resent envelope is idempotent everywhere', async () => {
    const seen: SeqEnvelope[] = [];
    const relay = createRelay({
      onCommit: (_r, env) => {
        seen.push(env);
      },
    });
    const witness = TestBed.runInInjectionContext(() => {
      const s = store<State>(initial());
      const mesh = meshSync(s, {
        room: 'clone',
        writer: 'ww',
        transport: directTransport(relay, { writer: 'ww' }),
      });
      return { s, mesh };
    });
    await settle();
    witness.s.title.set('room');
    await settle();

    // the same stored outbox, byte-cloned onto two disks (backup restore, profile copy)
    const [disk1, disk2, A] = await clonedOfflineJournal();

    const boot = (disk: JournalStore, over?: Partial<MeshSyncOptions>) =>
      TestBed.runInInjectionContext(() => {
        const s = store<State>(initial());
        const mesh = meshSync(s, {
          room: 'clone',
          writer: 'wa',
          transport: directTransport(relay, { writer: 'wa' }),
          outbox: { key: 'k', store: disk, crossTab: 'off' },
          ...over,
        });
        return { s, mesh };
      });

    const a1 = boot(disk1.store);
    await settle();
    expect(witness.s().n).toBe(42); // the restored offline write reached the room
    a1.mesh.close();
    await settle();

    const a2 = boot(disk2.store); // the clone restores and resends the SAME envelope
    await settle();

    // the duplicate is dedup'd by (origin, version): nothing double-applies, all converge
    expect(
      seen.filter((e) => e.origin === A && e.version === 1).length,
    ).toBeGreaterThanOrEqual(1);
    expect(witness.s()).toEqual({ title: 'room', n: 42 });
    expect(a2.s()).toEqual(witness.s());

    a2.mesh.close();
    witness.mesh.close();
  });

  it('two clones of one outbox continue ONE origin: the offline write is admitted once, and the clones displace each other instead of minting side by side', async () => {
    // One persisted outbox byte-cloned onto two disks. The origin belongs to the journal, so both
    // clones continue it: to the room they are one writer. A second hello from an origin displaces
    // the first connection, so at most one clone holds the seat at a time, and the relay admits
    // each (origin, version) once. Two clones that both write may still lose a write, as two
    // lockless tabs on one key do (crossTab 'off'): coordinating them is the application's duty.
    const [disk1, disk2, A] = await clonedOfflineJournal();

    const seen: SeqEnvelope[] = [];
    const relay = createRelay({
      onCommit: (_r, env) => {
        seen.push(env);
      },
    });
    const boot = (disk: JournalStore, writer: string) =>
      TestBed.runInInjectionContext(() => {
        const s = store<State>(initial());
        const mesh = meshSync(s, {
          room: 'clone',
          writer,
          transport: directTransport(relay, { writer }),
          outbox: { key: 'k', store: disk, crossTab: 'off' },
        });
        return { s, mesh };
      });

    // both boot as 'wa' — the writer the tail was recorded under (a byte clone is the same
    // principal on two disks; a tail under a FOREIGN writer is judged at restore, never resent)
    const a1 = boot(disk1.store, 'wa');
    const a2 = boot(disk2.store, 'wa');
    await settle();

    expect(a1.mesh.origin()).toBe(A); // the journal's origin, continued
    expect(a2.mesh.origin()).toBe(A); // by both clones

    expect(a1.s().n).toBe(42); // the cloned offline edit reached the room
    expect(a2.s().n).toBe(42);
    const carrying42 = seen.filter((e) =>
      e.ops.some(
        (o) =>
          o.kind === 'set' &&
          (o.path.length === 0
            ? (o.next as State | undefined)?.n === 42
            : o.path[0] === 'n' && o.next === 42),
      ),
    );
    expect(carrying42.map((e) => e.origin)).toEqual([A]); // admitted once, on the one origin

    a1.s.title.set('from-1');
    await settle();
    const live = [a1, a2].filter((t) => t.mesh.status() === 'live');
    expect(live.length).toBeLessThanOrEqual(1); // one origin, one seat
    const versions = seen.filter((e) => e.origin === A).map((e) => e.version);
    expect(new Set(versions).size).toBe(versions.length); // no dot admitted twice

    a1.mesh.close();
    a2.mesh.close();
  });
});
