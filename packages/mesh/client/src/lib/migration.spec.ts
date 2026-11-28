import { TestBed } from '@angular/core/testing';
import {
  createRelay,
  MESH_PROTO_VERSION,
  type Relay,
} from '@mmstack/mesh-protocol';
import { store } from '@mmstack/primitives/core';
import { agentSeat } from './agent-seat';
import { meshSync, type MeshSyncOptions } from './mesh-sync';
import {
  directTransport,
  type MeshTransport,
  type MeshTransportFactory,
} from './transport';

type State = { title: string; v: number };
const initial = (): State => ({ title: 'init', v: 0 });

function peer(relay: Relay, writer: string, over?: Partial<MeshSyncOptions>) {
  return TestBed.runInInjectionContext(() => {
    const s = store<State>(initial());
    const mesh = meshSync(s, {
      room: 'm',
      writer,
      transport: directTransport(relay, { writer }),
      ...over,
    });
    return { s, mesh };
  });
}
const flush = () => TestBed.tick();
// a shell starts a moment after it is created (its journal loads), and an own write is sent once
// its record is stored
async function settle(rounds = 30): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
    TestBed.tick();
  }
  if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
  else await new Promise<void>((r) => setTimeout(r, 0));
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
    TestBed.tick();
  }
}

/**
 * A deploy-job migrator: connects, emits the migration envelope, done. The root replace is
 * epoch-BUMPED — the migrator is an authorized bumper, and an un-bumped migration root-set
 * would let concurrent old-schema edits outrank the migrated value.
 */
function migrate(relay: Relay, root: State, schemaVersion: number): void {
  const conn = relay.connect(
    { send: () => undefined, close: () => undefined },
    { writer: 'migrator' },
  );
  conn.receive({
    t: 'hello',
    room: 'm',
    origin: 'mig',
    proto: MESH_PROTO_VERSION,
    policyVersion: 0,
    rid: 1,
    schemaVersion,
  });
  conn.receive({
    t: 'env',
    room: 'm',
    env: {
      proto: MESH_PROTO_VERSION,
      instance: relay.room('m')?.instance ?? '',
      origin: 'mig',
      writer: 'migrator',
      version: 1,
      hlc: { p: Date.now(), l: 0 },
      policyVersion: 0,
      ops: [{ kind: 'set', path: [], next: root, cites: [], epoch: 1 }],
      schemaVersion,
    },
  });
  conn.disconnect();
}

describe('schema migration  — client side', () => {
  it('a connected v0 client flips to "outdated" when a migration arrives', async () => {
    const relay = createRelay();
    const v0 = peer(relay, 'a', { schemaVersion: 0 });
    await settle();
    expect(v0.mesh.status()).toBe('live');

    migrate(relay, { title: 'migrated', v: 2 }, 1);
    await settle();

    expect(v0.mesh.health().status).toBe('outdated');
    expect(v0.mesh.health().reason).toBe('schema');
  });

  it('a v0 client reconnecting after a migration is rejected "schema" → outdated', async () => {
    const relay = createRelay();
    peer(relay, 'seed', { schemaVersion: 0 }); // establish the room
    await settle();
    migrate(relay, { title: 'migrated', v: 2 }, 1);

    const stale = peer(relay, 'late', { schemaVersion: 0 }); // older build joins the migrated room
    await settle();
    expect(stale.mesh.status()).toBe('ejected');
    expect(stale.mesh.health().status).toBe('outdated');
    expect(stale.mesh.health().reason).toBe('schema');
  });

  it('a v1 client joins the migrated room and gets the new-shape state', async () => {
    const relay = createRelay();
    peer(relay, 'seed', { schemaVersion: 0 });
    await settle();
    migrate(relay, { title: 'migrated', v: 2 }, 1);

    const fresh = peer(relay, 'new', { schemaVersion: 1 });
    await settle();
    expect(fresh.mesh.status()).toBe('live');
    expect(fresh.s()).toEqual({ title: 'migrated', v: 2 });
  });

  it('two v1 clients converge post-migration', async () => {
    const relay = createRelay();
    peer(relay, 'seed', { schemaVersion: 0 });
    await settle();
    migrate(relay, { title: 'migrated', v: 2 }, 1);

    const a = peer(relay, 'a', { schemaVersion: 1 });
    const b = peer(relay, 'b', { schemaVersion: 1 });
    await settle();
    a.s.v.set(9);
    flush();
    await settle();
    expect(a.s()).toEqual(b.s());
    expect(b.s().v).toBe(9);
  });
});

describe('schema migration: a reconnect whose delta crosses the migration row', () => {
  it('asks for a snapshot of the new generation instead of going live on the old doc', async () => {
    vi.useFakeTimers();
    try {
      const relay = createRelay();
      const conns: MeshTransport[] = [];
      const base = directTransport(relay, { writer: 'a' });
      const factory: MeshTransportFactory = () => {
        const t = base();
        conns.push(t);
        return t;
      };
      // a seed takes the minting boot's schema version into the room, so a v0 seat creates it
      const creator = agentSeat<State>(initial(), {
        room: 'm',
        writer: 'z',
        schemaVersion: 0,
        transport: directTransport(relay, { writer: 'z' }),
      });
      await settle();
      const a = agentSeat<State>(initial(), {
        room: 'm',
        writer: 'a',
        schemaVersion: 1,
        transport: factory,
      });
      await settle();
      a.setAtPath('title', 'x');
      await settle();
      expect(a.acked()).toBe(true);
      conns.at(-1)?.close(); // the socket drops just before the migration row
      migrate(relay, { title: 'migrated', v: 2 }, 1);
      await vi.advanceTimersByTimeAsync(20_000);
      await settle();
      expect(a.status()).toBe('live');
      const late = agentSeat<State>(initial(), {
        room: 'm',
        writer: 'b',
        schemaVersion: 1,
        transport: directTransport(relay, { writer: 'b' }),
      });
      await settle();
      expect(late.snapshot()).toEqual({ title: 'migrated', v: 2 });
      expect(a.snapshot()).toEqual(late.snapshot());
      expect(a.stableSnapshot()).toEqual(late.stableSnapshot());
      a.close();
      late.close();
      creator.close();
    } finally {
      vi.useRealTimers();
    }
  });
});
