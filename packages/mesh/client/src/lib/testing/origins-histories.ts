import { vi } from 'vitest';
import { bytes16, prng } from '../sim/prng';
import { mapJournalStore } from './journal-kv';
import {
  flush,
  hostDoc,
  originsWorld,
  type Doc,
  type OriginsClient,
} from './origins-world';

// Random histories of a room that forgets silent origins: clients with and without a saved outbox
// write, lose connections with writes and answers on the way, stay away over cuts and come back.
// The world's ledger judges every step; at the end all that is left is one document.

export type OriginsRun = {
  /** Undefined: the room never forgets. */
  readonly afterCuts?: number;
  /** The relay dies at times, and starts from what was stored. */
  readonly restarts?: boolean;
};

const FIELDS = ['title', 'other', 'items'] as const;
const shown = (d: Doc): string =>
  JSON.stringify([d.title, d.other, Object.entries(d.items).sort()]);

async function history(seed: number, opt: OriginsRun, steps: number) {
  const r = prng(seed);
  const w = originsWorld({
    afterCuts: opt.afterCuts,
    waits: r.bool(),
    journalLimit: r.pick([0, 3, 1000]),
  });
  const trail: string[] = [];
  let names = 0;
  const join = () => w.client(`p${names++}`);
  const disk = mapJournalStore(new Map());
  let saved: OriginsClient | undefined;

  const write = (c: OriginsClient, v: string): void => {
    const field = r.pick(FIELDS);
    if (field !== 'items') return c.set(field, v);
    const items = c.doc().items;
    const [row] = Object.keys(items);
    if (row && r.bool(0.3)) {
      c.doc.items[row].m.set(r.int(99));
      return c.sync.flush();
    }
    c.set('items', {
      ...(r.bool(0.6) ? items : {}),
      [r.pick(['u', 'v'])]: { n: r.int(99) },
    });
  };
  const some = async (n: number, move: () => void): Promise<void> => {
    for (let i = 0; i < n; i++) {
      move();
      await flush();
    }
  };

  const first = await join();
  if (r.bool(0.25)) {
    // the first one leaves around its seed: not sent, or sent with no answer heard
    first.link().toRelay();
    first.link().toClient();
    await flush();
    if (r.bool()) first.set('title', 'behind the seed');
    await some(r.int(3), () => first.link().toRelay());
    await first.leave(10 + r.int(60));
    trail.push('the seeder leaves');
  }
  if (r.bool(0.7)) await w.pump();
  await join();
  await join();
  if (r.bool(0.6)) saved = await w.client('s', { saved: disk });

  for (let i = 0; i < steps && !w.faults.length; i++) {
    const live = w.clients.filter((c) => c.isAlive);
    const c = r.pick(live);
    const link = r.pick(c.links);
    const x = r.float();
    w.pass(r.int(3));
    let what = c.name;
    if (x < 0.22) {
      write(c, `${seed}.${i}`);
      what += ' writes';
    } else if (x < 0.25) {
      c.sync.override(() => c.doc.title.set(`o${i}`));
      c.sync.flush();
      what += ' overrides';
    } else if (x < 0.42) {
      await some(1 + r.int(4), () => link.toRelay());
      what += ' up';
    } else if (x < 0.57) {
      await some(1 + r.int(5), () => link.toClient());
      what += ' down';
    } else if (x < 0.64) {
      await some(1 + r.int(3), () => w.owed.shift()?.());
      what = 'stored';
    } else if (x < 0.71) {
      c.link().lose();
      if (r.bool(0.6)) c.link().gone();
      what += ' loses its connection';
    } else if (x < 0.77) {
      c.reconnect();
      what += ' reconnects';
    } else if (x < 0.87) {
      const kind = r.float();
      const seedOf =
        kind < 0.85
          ? undefined
          : kind < 0.92 && w.older.length
            ? r.pick(w.older)
            : kind < 0.97
              ? w.registers()
              : hostDoc(w.now());
      what = `cut${seedOf ? ' to a document' : ''} ${w.cut(seedOf)}`;
    } else if (x < 0.9) {
      w.allowBumps(r.bool());
      what = 'bumps';
    } else if (x < 0.92) {
      if (live.length > 2 && !c.isSaved) c.kill();
      what += ' is gone';
    } else if (x < 0.94) {
      if (live.length < 6) await join();
      what = 'one joins';
    } else if (x < 0.95 && saved) {
      saved.kill();
      await flush();
      saved = await w.client('s', { saved: disk });
      what = 's boots again';
    } else if (x < 0.965 && opt.restarts) {
      await w.restart();
      what = 'the relay restarts';
    } else if (x < 0.98) {
      const conflict = c.session.conflicts()[0];
      if (r.bool()) conflict?.discard();
      else conflict?.reauthor();
      what += ' answers';
    } else {
      await w.pump();
      what = 'all moves';
    }
    trail.push(what);
    for (const y of live) {
      if (!y.isAlive || y.away <= 0) continue;
      y.away--;
      if (r.bool(0.12)) write(y, `away ${i}`);
      // a connection that dies before its welcome
      if (r.bool(0.06) && y.reconnect()) {
        if (r.bool()) y.link().toRelay();
        await flush();
        y.link().lose();
        y.link().gone();
        trail.push(`${y.name} connects and loses it`);
      }
    }
    if (c.isAlive && c.away <= 0 && r.bool(0.06)) {
      // the room takes some of what it writes, no answer arrives, and it stays away
      if (r.bool(0.7)) write(c, `last ${i}`);
      await flush();
      await some(r.int(4), () => c.link().toRelay());
      await c.leave(10 + r.int(50));
      trail.push(`${c.name} leaves for ${c.away}`);
    }
    if (r.bool(0.12)) {
      await w.pump();
      trail.push('all moves');
    }
    await flush();
  }

  for (const c of w.clients) c.away = 0;
  w.allowBumps(true);
  await w.pump();
  const live = w.clients.filter((c) => c.isAlive);
  for (let i = 0; i < 4; i++) {
    for (const c of live) for (const x of c.session.conflicts()) x.discard();
    await w.pump();
  }
  for (const c of live) c.link().lose();
  await w.pump();
  const late = await join();
  await w.pump();
  if (!opt.restarts)
    for (const c of live) {
      if (c.session.status() !== 'live')
        w.faults.push(`END ${c.name} is ${c.session.status()}`);
      if (c.session.unackedEnvs().length)
        w.faults.push(`END ${c.name} still has writes to send`);
      if (shown(c.doc()) !== shown(late.doc()))
        w.faults.push(
          `END ${c.name} ${shown(c.doc())} beside ${shown(late.doc())}`,
        );
    }
  for (const c of w.clients) if (c.isAlive) c.kill();
  return { faults: w.faults, counts: w.counts, trail };
}

/** Runs the histories of `count` seeds; tells the wrong ones with their steps, and what they reached. */
export async function originsHistories(
  from: number,
  count: number,
  opt: OriginsRun,
  steps = 120,
) {
  const wrong: string[] = [];
  const counts: Record<string, number> = {};
  const ids = prng(from);
  const spy = vi
    .spyOn(globalThis.crypto, 'randomUUID')
    .mockImplementation(
      () =>
        Array.from(bytes16(ids), (b) => b.toString(16).padStart(2, '0')).join(
          '',
        ) as ReturnType<Crypto['randomUUID']>,
    );
  try {
    for (let seed = from; seed < from + count; seed++) {
      const h = await history(seed, opt, steps);
      // a history runs in microtasks alone, and until a task ends nothing weakly held is let go
      await new Promise((resolve) => setTimeout(resolve));
      for (const [what, n] of h.counts) counts[what] = (counts[what] ?? 0) + n;
      if (h.faults.length)
        wrong.push(
          `seed ${seed}: ${h.faults.slice(0, 3).join('; ')}\n  ${h.trail.join(' | ')}`,
        );
    }
  } finally {
    spy.mockRestore();
  }
  return { wrong, counts };
}
