import { createWatch } from '@angular/core/primitives/signals';
import {
  createRelay,
  type OpPolicy,
  type Relay,
  type ServerMsg,
} from '@mmstack/mesh-protocol';
import {
  createHlcClock,
  createStoreContext,
  opSync,
  store,
  type OpEnvelope,
  type OpLogDriver,
} from '@mmstack/primitives/core';
import { expect, vi } from 'vitest';
import { meshSession, type MeshSessionHooks } from '../session';
import { openSessionJournal, restoreEngine } from '../session-boot';
import { floorAt, type JournalRecord } from '../session-journal';
import { directTransport, type MeshTransport } from '../transport';
import { mapJournalStore } from './journal-kv';

// A real session over a real relay, whose application code raises where a test asks it to.

export type Doc = {
  title: string;
  other: string;
  items: Record<string, number | { n: number }>;
};
export const initial = (): Doc => ({ title: 'init', other: 'init', items: {} });
export const ROOM = 'r';

export const settle = async (): Promise<void> => {
  for (let k = 0; k < 3; k++) {
    for (let i = 0; i < 20; i++) await Promise.resolve();
    await new Promise<void>((r) => setTimeout(r, 0));
  }
};
export const raisedBy = (fn: () => void): string | undefined => {
  try {
    fn();
    return undefined;
  } catch (error) {
    return (error as Error).message;
  }
};
const driver =
  (raisedAtTick?: (error: unknown) => void): OpLogDriver =>
  (run) => {
    let scheduled = false;
    const w = createWatch(
      () => run(),
      (x) => {
        if (scheduled) return;
        scheduled = true;
        queueMicrotask(() => {
          scheduled = false;
          try {
            x.run();
          } catch (error) {
            if (!raisedAtTick) throw error;
            raisedAtTick(error);
          }
        });
      },
      false,
    );
    w.notify();
    return { destroy: () => w.destroy() };
  };

export type Raiser =
  | 'added'
  | 'clock'
  | 'subscriber'
  | 'policy'
  | 'behind'
  | 'watch';

type Options = {
  readonly policy?: OpPolicy;
  readonly backing?: Map<string, unknown>;
  readonly session?: Partial<Parameters<typeof meshSession<Doc>>[0]>;
  readonly hooks?: Partial<MeshSessionHooks>;
  readonly transport?: (t: MeshTransport) => MeshTransport;
  /** Hears of each own write before the session does. */
  readonly early?: () => void;
  /** Hears of a raise as the engine takes a write up by itself; without it, that raise is nobody's. */
  readonly raisedAtTick?: (error: unknown) => void;
};

export const ends: (() => void)[] = [];

/** `relay` as a function answers which room the next connection meets. */
export async function client(
  relay: Relay | (() => Relay),
  name: string,
  opt: Options = {},
) {
  // how many times each raises from now on, after `skip` calls that do not
  const raises = new Map<Raiser, { skip: number; times: number }>();
  const hit = (who: Raiser): void => {
    const left = raises.get(who);
    if (!left || left.times === 0) return;
    if (left.skip-- > 0) return;
    left.times--;
    throw new Error(`${who} raised`);
  };
  const arm = (who: Raiser, times = 1, skip = 0): void =>
    void raises.set(who, { skip, times });

  const backing = opt.backing ?? new Map<string, unknown>();
  const { journal, origin } = await openSessionJournal({
    store: mapJournalStore(backing),
    key: 'k',
  });
  const groups: (readonly JournalRecord[])[] = [];
  const submit = journal.submit;
  journal.submit = (group) => {
    groups.push(group);
    return submit(group);
  };
  const doc = store<Doc>(initial(), createStoreContext());
  const hlc = createHlcClock();
  const sync = opSync(doc as never, {
    writer: name,
    origin,
    driver: driver(opt.raisedAtTick),
    clock: {
      next: () => {
        hit('clock');
        return hlc.next();
      },
      observe: (h) => {
        hit('clock');
        hlc.observe(h);
      },
    },
    emit: {
      added: () => {
        hit('added');
        return 'whole';
      },
    },
    emissionFloor: (path) => floorAt(journal.state(), path),
  });
  restoreEngine(sync, journal);
  sync.subscribe(() => opt.early?.());
  const sent: OpEnvelope[] = [];
  const ready: boolean[] = [];
  let hand = (_: ServerMsg): void => undefined;
  const reported: string[] = [];
  const statuses: string[] = [];
  let lose = (): void => undefined;
  // while muted, what is sent to the room is lost on the way
  const link = { mute: false };
  const session = meshSession({
    room: ROOM,
    writer: name,
    sync,
    journal,
    policyVersion: 0,
    policy: {
      canWrite: () => {
        hit('policy');
        return true;
      },
      ...opt.policy,
    },
    transport: () => {
      const t = directTransport(typeof relay === 'function' ? relay() : relay, {
        writer: name,
      })();
      lose = () => t.close();
      const through: MeshTransport = {
        ...t,
        send: (m) => {
          if (m.t === 'env') {
            if (link.mute) return;
            sent.push(m.env);
          }
          if (m.t === 'compact') ready.push(m.ready);
          t.send(m);
        },
        onMessage: (cb) => {
          hand = cb;
          return t.onMessage(cb);
        },
      };
      return opt.transport?.(through) ?? through;
    },
    reauthor: (intent) => sync.emitOps(intent.raws, { bump: intent.bump }),
    reconnect: { maxDelayMs: 1 },
    ...opt.session,
    hooks: {
      onStatus: (s) => void statuses.push(s),
      onCallbackError: (e) => void reported.push((e as Error).message),
      ...opt.hooks,
    },
  });
  sync.subscribe(() => hit('subscriber'));
  const watched = (
    [
      ['behind', () => sync.behind()],
      ['watch', () => doc()],
    ] as const
  ).map(([who, read]) => {
    const w = createWatch(
      () => void read(),
      (x) => {
        queueMicrotask(() => x.run());
        hit(who);
      },
      true,
    );
    w.run();
    return w;
  });
  const end = (): void => {
    for (const w of watched) w.destroy();
    session.close();
    sync.destroy();
  };
  ends.push(end);
  const live = async (): Promise<void> => {
    await vi.waitFor(() => expect(session.status()).toBe('live'));
    await settle();
  };
  /** The own writes of each group the journal was given, with what else is in it. */
  const written = (): string[] =>
    groups
      .map((g) =>
        g
          .filter((r) => r.k !== 'born' && r.k !== 'acked')
          .map((r) =>
            r.k === 'write' || r.k === 'seed'
              ? `${r.k} ${r.env.version}`
              : r.k === 'answered'
                ? `answer ${r.version} by ${r.replacement}`
                : r.k,
          )
          .join(', '),
      )
      .filter((g) => /write|seed/.test(g));
  const start = async (): Promise<void> => {
    session.connect();
    await live();
  };
  /** The next snapshot raises once: before the engine takes it, or after, as a watcher hears of it. */
  const raiseAtInstall = (
    when: 'before' | 'after',
    then?: () => void,
  ): void => {
    const hydrate = sync.hydrate;
    sync.hydrate = (...x) => {
      sync.hydrate = hydrate;
      try {
        if (when === 'before') throw new Error('the fold raised');
        arm('watch');
        hydrate(...x);
      } finally {
        then?.();
      }
    };
  };
  return {
    arm,
    raiseAtInstall,
    link,
    backing,
    journal,
    own: () => sync.versionOf(origin),
    doc,
    sync,
    session,
    sent,
    /** What the session told the relay of its readiness for a cut. */
    ready,
    /** A frame of the relay, as the current connection delivers it. */
    hand: (m: ServerMsg) => hand(m),
    reported,
    statuses,
    written,
    start,
    live,
    end,
    lose: () => lose(),
  };
}

export async function pair(policy: OpPolicy = {}, own?: OpPolicy) {
  const relay = createRelay({ policy: { verifyCitations: true, ...policy } });
  const a = await client(relay, 'a', { policy: own });
  await a.start();
  const b = await client(relay, 'b');
  await b.start();
  return { relay, a, b };
}

/** A pair whose `a` holds one conflict: an override the relay refused. */
export async function conflicted() {
  let mayBump = false;
  const p = await pair({ canBump: () => mayBump });
  p.a.sync.override(() => p.a.doc.title.set('mine'));
  await settle();
  await p.a.live();
  mayBump = true;
  expect(p.a.session.conflicts()).toHaveLength(1);
  return p;
}
