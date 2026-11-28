import { createWatch } from '@angular/core/primitives/signals';
import {
  type ClientMsg,
  type Hlc,
  type ServerMsg,
} from '@mmstack/mesh-protocol';
import {
  createStoreContext,
  opSync,
  store,
  type OpLogDriver,
} from '@mmstack/primitives/core';
import { meshSession } from './session';
import { openSessionJournal } from './session-boot';
import { floorAt } from './session-journal';
import type { MeshTransportFactory } from './transport';

type Doc = { title: string; count: number };
const initial = (): Doc => ({ title: 'init', count: 0 });
const h = (p: number, l = 0): Hlc => ({ p, l });

function scripted() {
  const sent: ClientMsg[] = [];
  let deliver: ((m: ServerMsg) => void) | undefined;
  const factory: MeshTransportFactory = () => {
    const cbs = new Set<(m: ServerMsg) => void>();
    deliver = (m) => {
      for (const cb of [...cbs]) cb(m);
    };
    return {
      send: (m) => sent.push(m),
      onMessage: (cb) => {
        cbs.add(cb);
        return () => cbs.delete(cb);
      },
      onClose: () => () => undefined,
      close: () => undefined,
    };
  };
  return { sent, factory, push: (m: ServerMsg) => deliver?.(m) };
}

const tick = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
  await new Promise<void>((r) => setTimeout(r, 0));
};

const welcome = {
  t: 'welcome',
  room: 'r',
  seq: 1,
  instance: 'g1',
  lineage: 'L',
  replayBase: 0,
  empty: false,
  schemaVersion: 0,
  peers: [],
  members: [],
  mode: 'snapshot',
  registers: [
    {
      path: [],
      siblings: [
        {
          kind: 'set',
          value: initial(),
          writer: 'seed',
          origin: 'seed',
          hlc: h(1),
          epoch: 0,
        },
      ],
      water: {},
    },
  ],
  wm: {},
  index: 0,
  reason: 'genesis',
  policy: 'discard',
  extent: {},
  preCutMax: {},
  firstStamps: {},
  receipts: {},
  ranges: {},
  settled: {},
} as const;

const microtaskDriver = (): OpLogDriver => (run) => {
  let scheduled = false;
  const w = createWatch(
    () => run(),
    (x) => {
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        x.run();
      });
    },
    false,
  );
  w.notify();
  return { destroy: () => w.destroy() };
};

/** A session over an engine that outlives it, ejected by the relay while nothing is outstanding. */
async function ejected() {
  const wire = scripted();
  const { journal, origin } = await openSessionJournal(undefined);
  const doc = store<Doc>(initial(), createStoreContext());
  const sync = opSync(doc as never, {
    writer: 'w',
    origin,
    driver: microtaskDriver(),
    emissionFloor: (path) => floorAt(journal.state(), path),
  });
  let outboxChanges = 0;
  const session = meshSession({
    room: 'r',
    writer: 'w',
    transport: wire.factory,
    sync,
    journal,
    policyVersion: 0,
    hooks: {
      onStatus: () => undefined,
      onChange: () => outboxChanges++,
    },
  });
  session.connect();
  const hello = wire.sent.find((m) => m.t === 'hello');
  wire.push({
    ...welcome,
    rid: hello?.t === 'hello' ? hello.rid : undefined,
  } as ServerMsg);
  await tick();
  wire.push({ t: 'eject', room: 'r', writer: 'w', reason: 'kicked' });
  const write = (count: number): void => {
    doc.set({ ...doc(), count });
    sync.flush();
  };
  return { session, write, changes: () => outboxChanges };
}

describe('meshSession: close() after an eject', () => {
  it('a write after the eject still counts as lost until close(), and tells nothing', async () => {
    const { session, write, changes } = await ejected();
    expect(session.status()).toBe('ejected');
    expect(session.hasUnacked()).toBe(false);
    const before = changes();
    write(1);
    expect(session.hasUnacked()).toBe(true);
    expect(session.acked()).toBe(false);
    expect(changes()).toBe(before);
    await expect(session.whenAcked()).rejects.toThrow('kicked');
    session.close();
    expect(session.hasUnacked()).toBe(true);
  });

  it('close() releases the engine: a later write reaches nothing and nothing changes', async () => {
    const { session, write, changes } = await ejected();
    session.close();
    expect(session.status()).toBe('ejected');
    const before = changes();
    write(1);
    expect(changes()).toBe(before);
    expect(session.hasUnacked()).toBe(false);
    await expect(session.whenAcked()).resolves.toBeUndefined();
  });
});
