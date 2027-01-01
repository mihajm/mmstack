/**
 * Pins what a session stores and sends when a write is left behind by a call that raised: a
 * re-author whose write the document took before a watcher raised, and a `recordTogether` whose own
 * flushes raised. A re-author's write is never stored or sent while its conflict is still unanswered,
 * and a failed group's write is never stored or sent at all.
 *
 * Not covered: whether such a write later completes the re-author or stays unsaved, what
 * `hasUnacked()` and `acked()` read after the raise, and the shells (`meshSync`, `agentSeat`).
 */
import { createWatch } from '@angular/core/primitives/signals';
import type { ClientMsg, ServerMsg } from '@mmstack/mesh-protocol';
import {
  createJournal,
  createStoreContext,
  journalStore,
  opSync,
  store,
  storeJournalPort,
  type JournalStore,
  type OpEnvelope,
  type OpLogDriver,
} from '@mmstack/primitives/core';
import { meshSession } from './session';
import { openSessionJournal, restoreEngine } from './session-boot';
import {
  floorAt,
  heldConflicts,
  pendingEnvelopes,
  type JournalState,
} from './session-journal';
import { SESSION_JOURNAL_OPTIONS } from './session-journal-handle';
import type { MeshTransportFactory } from './transport';

type Doc = { title: string; items: Record<string, { n: number }> };
type Backing = Map<string, unknown>;
type Sent = { readonly env: OpEnvelope; readonly over: Backing };

const ROOM = 'r';
const initial = (): Doc => ({ title: 'init', items: {} });
const copyOf = (backing: Backing): Backing =>
  new Map(structuredClone([...backing]));

const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
  await new Promise<void>((r) => setTimeout(r, 0));
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

const disk = (backing: Backing, stored: Backing[]): JournalStore =>
  journalStore({
    get: (k) => backing.get(k),
    update: (k, f) => {
      backing.set(k, structuredClone(f(backing.get(k))));
      stored.push(copyOf(backing));
    },
    del: (k) => void backing.delete(k),
  });

const readStored = async (backing: Backing): Promise<JournalState> => {
  const journal = createJournal(
    storeJournalPort(disk(copyOf(backing), []), 'k'),
    SESSION_JOURNAL_OPTIONS,
  );
  await journal.load();
  return journal.durable();
};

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

function scriptedRoom(onEnvelope: (env: OpEnvelope) => void) {
  const seq = 5;
  let rid: number | undefined;
  let deliver: ((m: ServerMsg) => void) | undefined;
  const transport: MeshTransportFactory = () => ({
    send: (m: ClientMsg) => {
      if (m.t === 'hello') rid = m.rid;
      if (m.t === 'env') onEnvelope(m.env);
    },
    onMessage: (cb) => {
      deliver = cb;
      return () => (deliver = undefined);
    },
    onClose: () => () => undefined,
    close: () => undefined,
  });
  return {
    transport,
    welcome: () =>
      deliver?.({
        t: 'welcome',
        room: ROOM,
        rid,
        seq,
        instance: 'i1',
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
                value: initial(),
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
      } as ServerMsg),
    refuse: (env: OpEnvelope) =>
      deliver?.({
        t: 'drop',
        room: ROOM,
        origin: env.origin,
        version: env.version,
        instance: env.instance,
        reason: 'citation',
        seq,
      }),
  };
}

async function liveSession(added: () => 'whole' | 'leaves' = () => 'whole') {
  const backing: Backing = new Map();
  const stored: Backing[] = [];
  const sent: Sent[] = [];
  const room = scriptedRoom((env) => sent.push({ env, over: copyOf(backing) }));
  const { journal, origin } = await openSessionJournal({
    store: disk(backing, stored),
    key: 'k',
  });
  const doc = store<Doc>(initial(), createStoreContext());
  const sync = opSync(doc as never, {
    writer: 'w',
    origin,
    driver: microtaskDriver(),
    emit: { added },
    emissionFloor: (path) => floorAt(journal.state(), path),
  });
  restoreEngine(sync, journal);
  const session = meshSession({
    room: ROOM,
    writer: 'w',
    transport: room.transport,
    sync,
    journal,
    policyVersion: 0,
    reauthor: (intent) => sync.emitOps(intent.raws, { bump: intent.bump }),
    hooks: { onStatus: () => undefined },
  });
  session.connect();
  room.welcome();
  await settle();
  expect(session.status()).toBe('live');
  const end = async (): Promise<void> => {
    session.close();
    sync.destroy();
    await settle();
  };
  return { session, sync, doc, room, stored, sent, end };
}

const raisedBy = (fn: () => void): string | undefined => {
  try {
    fn();
    return undefined;
  } catch (error) {
    return (error as Error).message;
  }
};

async function reauthorWatched(raises: boolean) {
  const s = await liveSession();
  s.doc.title.set('mine');
  s.sync.flush();
  await settle();
  const refused = s.sent[0].env;
  s.room.refuse(refused);
  s.room.welcome();
  await settle();
  expect(s.session.conflicts()).toHaveLength(1);
  expect(s.doc().title).toBe('init');

  const watch = createWatch(
    () => void s.doc(),
    () => {
      if (raises) throw new Error('the watcher raised');
    },
    true,
  );
  watch.run();
  const raised = raisedBy(() => void s.session.conflicts()[0].reauthor());
  watch.destroy();
  const shown = s.doc().title;
  await settle();
  s.sync.flush();
  await settle();

  const held = async (backing: Backing): Promise<boolean> =>
    heldConflicts(await readStored(backing)).length > 0;
  const replaces = (env: OpEnvelope): boolean => env.version > refused.version;
  const unanswered: string[] = [];
  let storedOnce = false;
  for (const backing of s.stored) {
    const written = pendingEnvelopes(await readStored(backing)).some(replaces);
    storedOnce ||= written;
    if (written && (await held(backing))) unanswered.push('stored');
  }
  const replacements = s.sent.filter((x) => replaces(x.env));
  for (const x of replacements) if (await held(x.over)) unanswered.push('sent');
  await s.end();
  return { raised, shown, unanswered, storedOnce, sent: replacements.length };
}

async function groupRaising(times: number) {
  let left = 0;
  const s = await liveSession(() => {
    if (left === 0) return 'whole';
    left--;
    throw new Error('the emit option raised');
  });
  left = times;
  const raised = raisedBy(() =>
    s.session.recordTogether(() => s.doc.items.set({ k: { n: 1 } })),
  );
  const unasked = left;
  await settle();
  s.sync.flush();
  await settle();

  const ordinary: string[] = [];
  for (const backing of s.stored)
    if (pendingEnvelopes(await readStored(backing)).length)
      ordinary.push('stored');
  ordinary.push(...s.sent.map(() => 'sent'));
  await s.end();
  return { raised, unasked, ordinary };
}

describe('MeshConflict.reauthor: a raise after the document took the write', () => {
  it('nothing raises: the write is stored and sent only with its conflict answered', async () => {
    const out = await reauthorWatched(false);
    expect(out.unanswered).toEqual([]);
    expect(out.raised).toBeUndefined();
    expect(out.storedOnce).toBe(true);
    expect(out.sent).toBe(1);
  });

  it('a watcher raises: the caller hears it, and the document shows the write', async () => {
    const out = await reauthorWatched(true);
    expect(out.raised).toBe('the watcher raised');
    expect(out.shown).toBe('mine');
  });

  it('a watcher raises: the write is stored with its answer and sent once, never without it', async () => {
    const out = await reauthorWatched(true);
    expect(out.unanswered).toEqual([]);
    expect(out.storedOnce).toBe(true);
    expect(out.sent).toBe(1);
  });
});

describe('MeshSession.recordTogether: a flush that raises', () => {
  it('the flush of the group raises, the one after it does not: the write is stored, and sent once', async () => {
    const out = await groupRaising(1);
    expect(out.ordinary).toContain('stored');
    expect(out.ordinary.filter((x) => x === 'sent')).toEqual(['sent']);
    expect(out.raised).toBe('the emit option raised');
    expect(out.unasked).toBe(0);
  });

  it('both flushes raise: the edit has no number yet, and a later flush sends it once', async () => {
    const out = await groupRaising(2);
    expect(out.ordinary).toContain('stored');
    expect(out.ordinary.filter((x) => x === 'sent')).toEqual(['sent']);
  });
});
