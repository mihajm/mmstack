import type { ServerMsg } from '@mmstack/mesh-protocol';
import { store } from '@mmstack/primitives';

import { meshSync } from './mesh-sync';
import {
  freshRoom,
  holds,
  peerScope,
  relaySocket,
  until,
} from './testing/browser';
import { localStorageStore } from './testing/outbox-tab';
import { webSocketTransport, type MeshTransportFactory } from './transport';

// served as source by Vite in its own document; built apart from the iframe on purpose
const tabModule = new URL('./testing/outbox-tab', import.meta.url);

type TabWindow = Window & {
  outboxTab?: { status(): string };
  tabError?: string;
};

/** A same-origin browsing context running one durable-outbox client. */
function openTab(q: Record<string, string>): HTMLIFrameElement {
  const src = new URL(tabModule);
  for (const [k, v] of Object.entries(q)) src.searchParams.set(k, v);
  const frame = document.createElement('iframe');
  frame.srcdoc = [
    '<!doctype html><script>',
    'addEventListener("error", (e) => (window.tabError = String(e.message)));',
    'addEventListener("unhandledrejection", (e) => (window.tabError = String(e.reason)));',
    `</script><script type="module" src="${src.href}"></script>`,
  ].join('');
  document.body.append(frame);
  return frame;
}

const tabStatus = (frame: HTMLIFrameElement): string => {
  const win = frame.contentWindow as TabWindow | null;
  if (win?.tabError) return `error: ${win.tabError}`;
  return win?.outboxTab?.status() ?? 'booting';
};

// The durable outbox's cross-tab single-writer lock (`crossTab: 'queue'`) with the real Web
// Locks API: two browsing contexts of one origin share an `outbox.key`. The first owns the lock
// and is live; the second waits until the first goes away, then takes the lock and goes live.
describe('durable outbox: cross-tab single-writer lock (real Web Locks)', () => {
  it('a second tab on the same key waits, then takes over when the first closes', async () => {
    const room = freshRoom('outbox');
    const key = freshRoom('outbox-key');

    const first = openTab({
      room,
      key,
      writer: 'tab-1',
      socket: relaySocket('tab-1'),
    });
    await until(
      () => tabStatus(first),
      (s) => s === 'live',
      20_000,
      'tab 1',
    );

    const injector = peerScope();
    const second = meshSync(store({ title: 'shared' }, { injector }), {
      room,
      writer: 'tab-2',
      transport: webSocketTransport(relaySocket('tab-2')),
      injector,
      outbox: { key, store: localStorageStore, crossTab: 'queue' },
    });
    await until(second.status, (s) => s === 'waiting', 5_000, 'tab 2 queued');
    await holds(second.status, (s) => s === 'waiting', 600, 'tab 2 waiting');

    first.remove();
    await until(second.status, (s) => s === 'live', 10_000, 'tab 2 takeover');

    injector.destroy();
    for (const k of [key, key + ':log', key + ':snap'])
      localStorage.removeItem(k);
  }, 40_000);
});

const heldNames = async (): Promise<string[]> =>
  ((await navigator.locks.query()).held ?? []).map((l) => l.name ?? '');
const lockOf = (key: string) => `@mmstack/mesh:outbox:${key}`;
const freed = async (key: string): Promise<void> => {
  for (let i = 0; i < 80 && (await heldNames()).includes(lockOf(key)); i++)
    await new Promise((r) => setTimeout(r, 25));
  expect(await heldNames()).not.toContain(lockOf(key));
};
const wipe = (key: string) => {
  for (const k of [key, key + ':log', key + ':snap'])
    localStorage.removeItem(k);
};

/** A transport the test scripts: it answers the hello with a welcome, and can eject. */
function scripted(room: string, writer: string) {
  let deliver: ((m: ServerMsg) => void) | undefined;
  const factory: MeshTransportFactory = () => {
    const cbs = new Set<(m: ServerMsg) => void>();
    deliver = (m) => {
      for (const cb of [...cbs]) cb(m);
    };
    return {
      send: (m) => {
        if (m.t === 'hello')
          queueMicrotask(() => deliver?.(welcome(room, m.rid)));
      },
      onMessage: (cb) => {
        cbs.add(cb);
        return () => cbs.delete(cb);
      },
      onClose: () => () => undefined,
      close: () => undefined,
    };
  };
  return {
    factory,
    eject: () => deliver?.({ t: 'eject', room, writer, reason: 'kicked' }),
  };
}

const welcome = (room: string, rid: number | undefined): ServerMsg =>
  ({
    t: 'welcome',
    room,
    rid,
    seq: 1,
    instance: 'g1',
    lineage: 'L',
    index: 0,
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
            value: { title: 'x' },
            writer: 'seed',
            origin: 'seed',
            hlc: { p: 1, l: 0 },
            epoch: 0,
          },
        ],
        water: {},
      },
    ],
    wm: {},
    reason: 'genesis',
    policy: 'replay',
    extent: {},
    preCutMax: {},
    firstStamps: {},
    receipts: {},
    ranges: {},
    settled: {},
  }) as unknown as ServerMsg;

// One page asks the real lock manager as one party: a handle of this page never stands in the way
// of another handle of this page that the first has let go of.
describe('durable outbox: one page, one party to the real Web Locks', () => {
  it('a clearOutbox() inside onEject resolves and wipes the outbox', async () => {
    const key = freshRoom('outbox-key');
    const room = 'r';
    const net = scripted(room, 'w');
    const injector = peerScope();
    let cleared: Promise<string> | undefined;
    const mesh = meshSync(store({ title: 'x' }, { injector }), {
      room,
      writer: 'w',
      transport: net.factory,
      injector,
      outbox: { key, store: localStorageStore, crossTab: 'queue' },
      onEject: () =>
        (cleared = mesh.clearOutbox().then(
          () => 'resolved',
          (e: Error) => `rejected ${e.message}`,
        )),
    });
    await until(mesh.status, (s) => s === 'live', 5_000, 'live');
    net.eject();
    await until(
      () => cleared,
      (c) => c !== undefined,
      2_000,
      'onEject',
    );
    expect(await cleared).toBe('resolved');
    await freed(key);
    injector.destroy();
    wipe(key);
  });

  for (const how of ['close then make', 'make two, close the first'] as const)
    it(`'ephemeral', ${how} in one turn: the new handle takes the lock and runs over the saved outbox`, async () => {
      const room = freshRoom('outbox');
      const key = freshRoom('outbox-key');
      const make = (writer: string) => {
        const injector = peerScope();
        const mesh = meshSync(store({ title: writer }, { injector }), {
          room,
          writer,
          transport: webSocketTransport(relaySocket(writer)),
          injector,
          outbox: { key, store: localStorageStore, crossTab: 'ephemeral' },
        });
        return { mesh, injector };
      };
      let origin: string | null = null;
      const a = make('wa');
      if (how === 'close then make') {
        await until(a.mesh.status, (s) => s === 'live', 10_000, 'a live');
        origin = a.mesh.origin();
        a.mesh.close();
      }
      const b = make('wb');
      if (how !== 'close then make') a.mesh.close();
      await until(b.mesh.status, (s) => s === 'live', 10_000, 'b live');
      expect(await heldNames()).toContain(lockOf(key));
      expect(localStorage.getItem(key + ':log')).not.toBeNull();
      if (origin !== null) expect(b.mesh.origin()).toBe(origin);
      a.injector.destroy();
      b.injector.destroy();
      await freed(key);
      wipe(key);
    }, 30_000);
});
