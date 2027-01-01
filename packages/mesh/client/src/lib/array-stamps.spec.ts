import { TestBed } from '@angular/core/testing';
import {
  createRelay,
  MESH_PROTO_VERSION,
  type ClientMsg,
  type Relay,
} from '@mmstack/mesh-protocol';
import {
  createJournal,
  store,
  storeJournalPort,
  type ArrayStamps,
  type OpEnvelope,
} from '@mmstack/primitives/core';
import { agentSeat } from './agent-seat';
import { meshSync, type MeshSyncOptions } from './mesh-sync';
import type { DataChannelLike } from './peer-links';
import type { JournalRecord } from './session-journal';
import { SESSION_JOURNAL_OPTIONS } from './session-journal-handle';
import { loadStored, mapJournalStore } from './testing/journal-kv';
import { directTransport, type MeshTransportFactory } from './transport';
import { webRtcMesh } from './webrtc-mesh';

// Nothing on the way of a write reads the stamps of its array, so a road that loses them loses them
// silently. Each spec sends them down one road of a client and compares what comes out.

type Doc = { todos: { id: number; done: boolean }[] };
const initial = (): Doc => ({ todos: [] });
const ROWS = [
  { id: 1, done: true },
  { id: 2, done: false },
];
const STAMPS: ArrayStamps = {
  base: '12sdyoh.17k2cya',
  origins: ['a', 'z'],
  dots: [[1, 1, 3]],
  places: [[[0, 'done']], [[1, 'done']]],
  seen: [[0, 1, 0, 2]],
};

const listFrom = (origin: string, over: Partial<OpEnvelope> = {}) =>
  ({
    proto: MESH_PROTO_VERSION,
    instance: '',
    origin,
    writer: origin,
    version: 1,
    hlc: { p: Date.now(), l: 0 },
    policyVersion: 0,
    ops: [
      {
        kind: 'set',
        path: ['todos'],
        next: ROWS,
        cites: [],
        epoch: 0,
        st: STAMPS,
      },
    ],
    ...over,
  }) as OpEnvelope;

async function settle(): Promise<void> {
  for (let turn = 0; turn < 2; turn++) {
    for (let i = 0; i < 20; i++) {
      await Promise.resolve();
      TestBed.tick();
    }
    await new Promise<void>((r) => setTimeout(r, 0));
  }
}

const mesh = (
  relay: Relay,
  writer: string,
  over: Partial<MeshSyncOptions> = {},
) =>
  TestBed.runInInjectionContext(() =>
    meshSync(store<Doc>(initial()), {
      room: 'r',
      writer,
      transport: directTransport(relay, { writer }),
      ...over,
    }),
  );
const seat = (relay: Relay, writer: string) =>
  agentSeat<Doc>(initial(), {
    room: 'r',
    writer,
    transport: directTransport(relay, { writer }),
  });

/** A member that writes by hand: no client makes stamps of its own yet. */
const raw = (relay: Relay, origin: string) => {
  const conn = relay.connect(
    { send: () => undefined, close: () => undefined },
    { writer: origin },
  );
  conn.receive({
    t: 'hello',
    room: 'r',
    origin,
    proto: MESH_PROTO_VERSION,
    policyVersion: 0,
    rid: 1,
  });
  return {
    write: (env: OpEnvelope) =>
      conn.receive({
        t: 'env',
        room: 'r',
        env: { ...env, instance: relay.room('r')?.instance ?? '' },
      } as ClientMsg),
  };
};
const stampsAt = ({ sync }: Pick<ReturnType<typeof mesh>, 'sync'>) =>
  sync.liveAt(['todos']).map((s) => s.st);

describe('array stamps through a room', () => {
  it('a member and a late joiner hold them, a tab and a seat alike', async () => {
    const relay = createRelay();
    const a = mesh(relay, 'a');
    await settle();
    const s = seat(relay, 's');
    await settle();
    raw(relay, 'b').write(listFrom('b'));
    await settle();
    expect(stampsAt(a)).toEqual([STAMPS]);
    expect(stampsAt(s)).toEqual([STAMPS]);
    const late = mesh(relay, 'c');
    const lateSeat = seat(relay, 'd');
    await settle();
    expect(stampsAt(late)).toEqual([STAMPS]);
    expect(stampsAt(lateSeat)).toEqual([STAMPS]);
  });

  it('a member that lives through a cut holds them after it', async () => {
    const relay = createRelay({ policy: { verifyCitations: true } });
    const a = mesh(relay, 'a');
    await settle();
    raw(relay, 'b').write(listFrom('b'));
    await settle();
    const before = a.generation()?.instance;
    expect(relay.cut('r', { reason: 'compaction' })).toBe(true);
    await settle();
    expect(a.generation()?.instance).not.toBe(before);
    expect(stampsAt(a)).toEqual([STAMPS]);
  });
});

describe('array stamps in a saved outbox', () => {
  const savedWith = async (relay: Relay, over: Partial<OpEnvelope> = {}) => {
    const backing = new Map<string, unknown>();
    const outbox = {
      key: 'k',
      store: mapJournalStore(backing),
      crossTab: 'off' as const,
    };
    const first = mesh(relay, 'a', { outbox });
    await settle();
    await first.whenAcked();
    const instance = first.generation()?.instance;
    first.close();
    await settle();
    const journal = createJournal(
      storeJournalPort(mapJournalStore(backing), 'k'),
      SESSION_JOURNAL_OPTIONS,
    );
    const { state } = await journal.load();
    const env = listFrom(state.origin as string, {
      writer: 'a',
      version: 90,
      instance,
      ...over,
    });
    const write: JournalRecord = {
      k: 'write',
      env,
      intent: {
        raws: [{ kind: 'set', path: ['todos'], next: ROWS }],
        bump: false,
      },
    };
    await journal.record([write]);
    journal.close();
    return { backing, outbox };
  };
  const recording = (relay: Relay) => {
    const sent: OpEnvelope[] = [];
    const transport: MeshTransportFactory = () => {
      const inner = directTransport(relay, { writer: 'a' })();
      return {
        ...inner,
        send: (msg) => {
          if (msg.t === 'env') sent.push(msg.env);
          inner.send(msg);
        },
      };
    };
    return { sent, transport };
  };

  it('a write saved with them is read back, shown and sent with them', async () => {
    const relay = createRelay();
    const { backing, outbox } = await savedWith(relay);
    const { state } = await loadStored(backing, 'k');
    expect(JSON.stringify(state)).toContain(`"st":${JSON.stringify(STAMPS)}`);
    const { sent, transport } = recording(relay);
    const a = mesh(relay, 'a', { outbox, transport });
    await settle();
    expect(sent.map((e) => e.ops[0].st)).toEqual([STAMPS]);
    expect(stampsAt(a)).toEqual([STAMPS]);
    const b = mesh(relay, 'b');
    await settle();
    expect(stampsAt(b)).toEqual([STAMPS]);
  });

  it('a write saved before a cut is sent into the next generation with them', async () => {
    const relay = createRelay({ policy: { verifyCitations: true } });
    const { outbox } = await savedWith(relay);
    expect(relay.cut('r', { reason: 'compaction' })).toBe(true);
    const { sent, transport } = recording(relay);
    const a = mesh(relay, 'a', { outbox, transport });
    await settle();
    expect(sent.map((e) => [e.instance, e.ops[0].st])).toEqual([
      [relay.room('r')?.instance, STAMPS],
    ]);
    expect(a.conflicts()).toEqual([]);
    expect(stampsAt(a)).toEqual([STAMPS]);
  });

  it('a write saved under protocol 7 is not sent; it is listed as incompatible, with its values', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const relay = createRelay();
    const { outbox } = await savedWith(relay, {
      proto: 7,
      ops: [{ kind: 'set', path: ['todos'], next: ROWS, cites: [], epoch: 0 }],
    });
    const { sent, transport } = recording(relay);
    const a = mesh(relay, 'a', { outbox, transport });
    await settle();
    expect(a.status()).toBe('live');
    expect(sent).toEqual([]);
    expect(a.health().droppedOfflineWrites).toBe(1);
    expect(a.unstored().map((u) => [u.reason, u.env.ops[0]])).toEqual([
      [
        'incompatible',
        expect.objectContaining({ path: ['todos'], next: ROWS }),
      ],
    ]);
    a.close();
    warn.mockRestore();
  });
});

describe('array stamps between two peers', () => {
  it('a write that comes over a data channel, and the state sent to a peer that asks', async () => {
    const relay = createRelay();
    let deliver: (frame: string) => void = () => undefined;
    const frames: { t: string; state?: { registers: unknown[] } }[] = [];
    const channel: DataChannelLike = {
      send: (frame) => void frames.push(JSON.parse(frame)),
      onMessage: (cb) => {
        deliver = cb;
        return () => undefined;
      },
      onOpen: (cb) => {
        cb();
        return () => undefined;
      },
      onClose: () => () => undefined,
      close: () => undefined,
    };
    const peer = TestBed.runInInjectionContext(() =>
      webRtcMesh(store<Doc>(initial()), {
        room: 'r',
        writer: 'a',
        signaling: directTransport(relay, { writer: 'a' }),
        connector: () => ({
          channel,
          signal: () => undefined,
          close: () => undefined,
        }),
      }),
    );
    raw(relay, 'b');
    await settle();
    deliver(JSON.stringify({ t: 'env', env: listFrom('b') }));
    await settle();
    deliver(JSON.stringify({ t: 'hello', wm: {} }));
    await settle();
    const answer = frames.filter((f) => f.t === 'state').at(-1);
    expect(answer?.state?.registers).toEqual([
      expect.objectContaining({
        path: ['todos'],
        siblings: [expect.objectContaining({ origin: 'b', st: STAMPS })],
      }),
    ]);
    peer.close();
  });
});
