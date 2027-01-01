/**
 * What a client says of its own journal in its hello: `passing` where it is held in memory, so the
 * relay may forget the origin once it went silent; nothing where a saved outbox keeps it.
 */
import { TestBed } from '@angular/core/testing';
import { createRelay, type ClientMsg } from '@mmstack/mesh-protocol';
import { store, type JournalStore } from '@mmstack/primitives/core';
import { agentSeat } from './agent-seat';
import { meshSync, type MeshSyncOptions } from './mesh-sync';
import { installFakeLocks } from './testing/fake-locks';
import { loadStored, mapJournalStore, plantBatch } from './testing/journal-kv';
import { directTransport } from './transport';

type Doc = { title: string };
type Hello = Extract<ClientMsg, { t: 'hello' }>;

const settle = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) {
    TestBed.tick();
    await new Promise<void>((done) => setTimeout(done, 5));
  }
};

const page = () => {
  const relay = createRelay();
  const plain = directTransport(relay, { writer: 'w' });
  const recorded = () => {
    const hellos: Hello[] = [];
    let drop: (() => void) | undefined;
    const transport = () => {
      const t = plain();
      return {
        ...t,
        send: (m: ClientMsg) => {
          if (m.t === 'hello') hellos.push(m);
          t.send(m);
        },
        onClose: (cb: (code: number, reason: string) => void) => {
          drop = () => cb(1006, '');
          return t.onClose(cb);
        },
      };
    };
    return { hellos, transport, lose: () => drop?.() };
  };
  const mesh = async (
    over: Partial<MeshSyncOptions> = {},
    from: <T>(boot: () => T) => T = (boot) => boot(),
  ) => {
    const r = recorded();
    from(() =>
      TestBed.runInInjectionContext(() => {
        const made = store<Doc>({ title: 'i' });
        meshSync(made, {
          room: 'r',
          writer: 'w',
          transport: r.transport,
          ...over,
        });
        return made;
      }),
    );
    await settle();
    return r;
  };
  return { mesh, recorded };
};
const outbox = (s: JournalStore): Partial<MeshSyncOptions> => ({
  outbox: { store: s, key: 'k', crossTab: 'ephemeral' },
});

describe('passing, in the hello', () => {
  it('a handle with no outbox says it, at every hello and with a new origin each time', async () => {
    const { mesh } = page();
    const a = await mesh();
    a.lose();
    await new Promise<void>((done) => setTimeout(done, 700));
    const b = await mesh();
    expect(a.hellos.length).toBeGreaterThan(1);
    for (const m of [...a.hellos, ...b.hellos]) expect(m.passing).toBe(true);
    expect(b.hellos[0].origin).not.toBe(a.hellos[0].origin);
  });

  it('a handle with a saved outbox does not, on its first boot and on the next', async () => {
    const { mesh } = page();
    const backing = new Map<string, unknown>();
    const first = await mesh(outbox(mapJournalStore(backing)));
    TestBed.resetTestingModule();
    const next = await mesh(outbox(mapJournalStore(backing)));
    expect(next.hellos[0].origin).toBe(first.hellos[0].origin);
    for (const m of [...first.hellos, ...next.hellos])
      expect(m).not.toHaveProperty('passing');
  });

  it('a handle whose outbox another one holds says it, under an origin that is not saved', async () => {
    const locks = installFakeLocks();
    try {
      const { mesh } = page();
      const backing = new Map<string, unknown>();
      const owner = await mesh(outbox(mapJournalStore(backing)));
      const beside = await mesh(outbox(mapJournalStore(backing)), (boot) =>
        locks.as(locks.tab(), boot),
      );
      expect(owner.hellos[0]).not.toHaveProperty('passing');
      expect(beside.hellos[0].passing).toBe(true);
      const saved = (await loadStored(backing, 'k')).state.origin;
      expect(owner.hellos[0].origin).toBe(saved);
      expect(beside.hellos[0].origin).not.toBe(saved);
    } finally {
      locks.restore();
    }
  });

  it('a handle whose outbox cannot be read says it, under an origin that is not saved', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { mesh } = page();
      const backing = new Map<string, unknown>();
      const first = await mesh(outbox(mapJournalStore(backing)));
      TestBed.resetTestingModule();
      plantBatch(backing, 'k', [
        { k: 'write', env: { version: 90 }, intent: { raws: [], bump: false } },
      ]);
      const next = await mesh(outbox(mapJournalStore(backing)));
      expect(next.hellos[0].passing).toBe(true);
      expect(next.hellos[0].origin).not.toBe(first.hellos[0].origin);
    } finally {
      warn.mockRestore();
    }
  });

  it('an agent seat says it', async () => {
    const { recorded } = page();
    const r = recorded();
    TestBed.runInInjectionContext(() =>
      agentSeat<Doc>(
        { title: 'i' },
        { room: 'r', writer: 'w', transport: r.transport },
      ),
    );
    await settle();
    expect(r.hellos[0].passing).toBe(true);
  });
});
