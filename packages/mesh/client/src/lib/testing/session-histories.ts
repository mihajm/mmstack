import type { Relay } from '@mmstack/mesh-protocol';
import { createRelay } from '@mmstack/mesh-protocol';
import { vi } from 'vitest';
import { bytes16, prng } from '../sim/prng';
import type { MeshTransport } from '../transport';
import { loadStored } from './journal-kv';
import {
  client,
  type Doc,
  ends,
  type Raiser,
  raisedBy,
  ROOM,
} from './taken-world';

// Random histories of one session over a real relay, with a quiet peer in the room. At any step code
// of the application or its transport raises. At the end nothing raises any more, and whatever
// happened, the two documents and one of a newcomer are the same, every write is recorded and
// answered, and every waiter was told.

type Client = Awaited<ReturnType<typeof client>>;

const RAISERS: readonly Raiser[] = [
  'added',
  'clock',
  'subscriber',
  'policy',
  'behind',
  'watch',
];
const TRANSPORT = [
  'open',
  'send',
  'close',
  'onMessage',
  'onClose',
  'off',
] as const;
type TransportCall = (typeof TRANSPORT)[number];

export const ACTS = [
  'title',
  'other',
  'items',
  'override',
  'group',
  'commit',
  'reauthor',
  'reauthor in an override',
  'write as it is told',
  'answer as it is told',
  'peer',
  'peer',
  'lose',
  'cut',
  'rest',
  'ready',
  'room anew',
  'close',
  'close as it is told',
  'wait',
] as const;
export type Act = (typeof ACTS)[number];

export type History = {
  /** What is wrong at the end; empty when all holds. */
  readonly wrong: readonly string[];
  /** Each step: the act, who was to raise, and what reached the caller. */
  readonly trail: readonly string[];
  readonly did: readonly Act[];
  /** Who raised at least once. */
  readonly raised: readonly string[];
};

const shown = (doc: Doc): string =>
  JSON.stringify([doc.title, doc.other, Object.entries(doc.items).sort()]);

// fires a reconnect, and never the limit of a hello
const rest = (): Promise<unknown> => vi.advanceTimersByTimeAsync(700);

/** The history of `seed`: the same one each time, ids, clocks and timers included. */
export async function history(seed: number, steps = 14): Promise<History> {
  const r = prng(seed);
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'Date'],
    now: 1_000_000,
  });
  const ids = prng(seed + 0.5 * 2 ** 31);
  const spies = [
    vi.spyOn(Math, 'random').mockImplementation(() => ids.float()),
    vi
      .spyOn(globalThis.crypto, 'randomUUID')
      .mockImplementation(
        () =>
          Array.from(bytes16(ids), (b) => b.toString(16).padStart(2, '0')).join(
            '',
          ) as ReturnType<Crypto['randomUUID']>,
      ),
  ];
  try {
    return await run(seed, steps, r);
  } finally {
    for (const end of ends.splice(0)) raisedBy(end);
    for (const spy of spies) spy.mockRestore();
    vi.useRealTimers();
  }
}

async function run(
  seed: number,
  steps: number,
  r: ReturnType<typeof prng>,
): Promise<History> {
  const wrong: string[] = [];
  const trail: string[] = [];
  const did = new Set<Act>();
  const raised = new Set<string>();

  let mayBump = false;
  const room = (): Relay =>
    createRelay({ policy: { verifyCitations: true, canBump: () => mayBump } });
  let relay = room();
  const backing = new Map<string, unknown>();

  let failing: { call: TransportCall; times: number } | null = null;
  const hit = (call: TransportCall): void => {
    if (failing?.call !== call || failing.times === 0) return;
    failing.times--;
    raised.add(call);
    throw new Error(`${call} raised`);
  };
  const transport = (t: MeshTransport): MeshTransport => {
    hit('open');
    const off = (unsubscribe: () => void) => () => {
      unsubscribe();
      hit('off');
    };
    return {
      send: (m) => {
        hit('send');
        t.send(m);
      },
      close: () => {
        t.close();
        hit('close');
      },
      onMessage: (cb) => {
        hit('onMessage');
        return off(t.onMessage(cb));
      },
      onClose: (cb) => {
        hit('onClose');
        return off(t.onClose(cb));
      },
    };
  };

  // run once, as the engine tells an own write and before the session hears of it
  let asTold: (() => void) | null = null;
  const waiting = new Map<number, string>();
  let asked = 0;
  const wait = (c: Client): void => {
    const n = asked++;
    waiting.set(n, `waiter ${n}`);
    c.session.whenAcked().then(
      () => waiting.delete(n),
      () => waiting.delete(n),
    );
  };
  const note = (message: string): void => {
    const who = / raised$/.test(message) ? message.slice(0, -7) : message;
    raised.add(who);
  };
  const boot = async (): Promise<Client> => {
    const c = await client(() => relay, 'a', {
      backing,
      transport,
      raisedAtTick: (e) => note((e as Error).message),
      early: () => {
        const act = asTold;
        asTold = null;
        act?.();
      },
      hooks: { onCallbackError: (e) => note((e as Error).message) },
    });
    c.session.connect();
    await rest();
    return c;
  };
  let a = await boot();
  const b = await client(() => relay, 'b');
  b.session.connect();
  await rest();
  let frontier = a.sync.captureFrontier();

  // two calls of `close`: the second one does nothing, and what the first left says so for good
  const reboot = async (): Promise<void> => {
    raisedBy(() => a.session.close());
    const isSaved = a.session.acked();
    const again = raisedBy(() => a.session.close());
    if (again) wrong.push(`the second close raised: ${again}`);
    if (a.session.acked() !== isSaved)
      wrong.push('acked changed after a close');
    raisedBy(a.end);
    await rest();
    if (waiting.size) wrong.push(`closed: ${[...waiting.values()]} not told`);
    waiting.clear();
    a = await boot();
    if (isSaved && a.session.unackedEnvs().length)
      wrong.push('closed as acknowledged, and the next boot has more to send');
    frontier = a.sync.captureFrontier();
  };

  const act = (what: Act, v: string): unknown => {
    const { doc, sync, session } = a;
    const write = (field: 'title' | 'other', value = v): void => {
      doc[field].set(value);
      if (r.bool(0.6)) sync.flush();
    };
    const conflict = session.conflicts()[0];
    switch (what) {
      case 'title':
      case 'other':
        return write(what);
      case 'items':
        // a new record asks `emit.added`; now and then the others go
        doc.items.set({
          ...(r.bool(0.8) ? doc().items : {}),
          [r.pick(['u', 'v', 'w', 'x', 'y', 'z'])]: { n: r.int(99) },
        });
        if (r.bool(0.6)) sync.flush();
        return;
      case 'override':
        return sync.override(() => doc.title.set(v));
      case 'group':
        return session.recordTogether(() => {
          sync.emitOps([{ kind: 'set', path: ['title'], next: v, prev: '' }]);
          sync.emitOps([{ kind: 'set', path: ['other'], next: v, prev: '' }]);
        });
      case 'commit':
        sync.commitScope(frontier, () => doc.other.set(v));
        frontier = sync.captureFrontier();
        return;
      case 'reauthor':
        return conflict?.reauthor();
      case 'reauthor in an override':
        return sync.override(() => {
          if (conflict) conflict.reauthor();
          else session.recordTogether(() => doc.title.set(v));
        });
      case 'write as it is told':
        asTold = () => doc.other.set(`${v} told`);
        return write('title');
      case 'answer as it is told':
        asTold = () => {
          if (!conflict)
            session.recordTogether(() => doc.other.set(`${v} told`));
          else if (r.bool()) conflict.discard();
          else conflict.reauthor();
        };
        return write('title');
      case 'close as it is told':
        asTold = () => {
          session.close();
          session.close();
        };
        return write('title');
      case 'peer':
        b.doc[r.pick(['title', 'other'] as const)].set(`peer ${v}`);
        return b.sync.flush();
      case 'cut':
        return void relay.cut(ROOM, { reason: 'compaction' });
      case 'ready':
        return session.declareReady(r.bool(0.7));
      case 'wait':
        wait(a);
        return write('title');
      case 'lose':
        return a.lose();
      case 'room anew':
        relay = room();
        b.lose();
        return a.lose();
      case 'close':
        // with a write under way, or with nothing
        if (r.bool(0.3)) return;
        doc.title.set(v);
        return wait(a);
      case 'rest':
        return;
    }
  };

  for (let i = 0; i < steps; i++) {
    mayBump = r.bool();
    const what = r.pick(ACTS);
    did.add(what);
    const times = r.bool(0.7) ? 1 : 2;
    let who: string | undefined;
    if (r.bool(0.35)) {
      const raiser =
        what === 'items' && r.bool()
          ? 'added'
          : what === 'peer' && r.bool()
            ? 'clock'
            : r.pick(RAISERS);
      a.arm(raiser, times, what === 'peer' ? 0 : r.int(2));
      who = raiser;
    } else if (r.bool(0.25)) {
      const call = r.pick(TRANSPORT);
      failing = { call, times };
      who = call;
    }
    const told = raisedBy(() => void act(what, `${seed}.${i}`));
    if (told) note(told);
    trail.push(
      `${what}${who ? ` (${who} ${times})` : ''}${told ? `: ${told}` : ''}`,
    );
    if (
      a.session.acked() &&
      a.own() > a.journal.state().versionHigh &&
      a.session.status() !== 'closed'
    )
      wrong.push(`${what}: acknowledged over a write that is not recorded`);
    if (what !== 'close' && r.bool(0.8)) await rest();
    if (what === 'close' || a.session.status() === 'closed') await reboot();
    for (const x of RAISERS) a.arm(x, 0);
    failing = null;
    asTold = null;
  }

  // nothing raises from here on
  mayBump = true;
  raisedBy(() => a.sync.flush());
  await rest();
  a.sync.flush();
  await rest();
  const compare = (when: string): void => {
    if (a.session.status() !== 'live')
      wrong.push(`${when}: the session is ${a.session.status()}`);
    if (shown(a.doc()) !== shown(b.doc()))
      wrong.push(`${when}: ${shown(a.doc())} beside ${shown(b.doc())}`);
  };
  for (const c of a.session.conflicts()) c.discard();
  await rest();
  compare('at rest');
  a.lose();
  await rest();
  for (const c of a.session.conflicts()) c.discard();
  await rest();
  compare('after a reconnect');
  const late = await client(() => relay, 'c');
  late.session.connect();
  await rest();
  if (shown(late.doc()) !== shown(a.doc()))
    wrong.push(`a newcomer: ${shown(late.doc())} beside ${shown(a.doc())}`);
  if (!a.session.acked()) wrong.push('not acknowledged at rest');
  if (!a.sync.settled()) wrong.push('not settled at rest');
  if (waiting.size) wrong.push(`${[...waiting.values()]} not told`);
  const stored = await loadStored(backing, 'k');
  if (stored.state.versionHigh < a.own())
    wrong.push(
      `write ${a.own()} is not recorded, ${stored.state.versionHigh} is the last`,
    );
  let top = 0;
  const seen = new Set<number>();
  for (const { version } of a.sent) {
    if (!seen.has(version) && version < top)
      wrong.push(`write ${version} was first sent after ${top}`);
    seen.add(version);
    top = Math.max(top, version);
  }
  return { wrong, trail, did: [...did], raised: [...raised] };
}

/** Runs the histories of `count` seeds and tells the ones that went wrong, with their steps. */
export async function histories(from: number, count: number) {
  const wrong: string[] = [];
  const did = new Map<Act, number>();
  const raised = new Map<string, number>();
  for (let seed = from; seed < from + count; seed++) {
    const h = await history(seed);
    for (const x of h.did) did.set(x, (did.get(x) ?? 0) + 1);
    for (const x of h.raised) raised.set(x, (raised.get(x) ?? 0) + 1);
    if (h.wrong.length)
      wrong.push(
        `seed ${seed}: ${h.wrong.join('; ')}\n  ${h.trail.join(' | ')}`,
      );
  }
  return { wrong, did, raised };
}

/** Everyone a history can make raise. */
export const EVERY_RAISER: readonly string[] = [...RAISERS, ...TRANSPORT];
