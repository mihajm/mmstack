import { signal, untracked, type WritableSignal } from '@angular/core';
import { createWatch } from '@angular/core/primitives/signals';
import { TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';
import { createHlcClock } from './hlc';
import {
  defaultFold,
  OP_PROTO_VERSION,
  opSync,
  type OpEnvelope,
  type OpSyncCheckpoint,
  type SyncOp,
} from './op-sync';

// The edges of `receive` and `hydrate` on the real `opSync` that the scenarios of
// `atomic-receive.model.transcription.spec.ts` do not reach: a call back into the replica while an
// envelope is being taken, two raises in one call, a raise between the fold and the document's
// set, and what an own write cites and which epoch it carries after a call that did not happen.
//
// A scenario listed in `RED` is one the code does not meet yet: it runs under `it.fails`, so the
// file is green while the defect stands and turns red when the defect is fixed. Fixing one means
// removing its name from `RED`.
//
// Nobody is told inside a receive or a hydrate: subscribers are told of an own write after the
// step. Two scenarios hold only because of it: "a subscriber of the own send is
// told when the document already shows the envelope" and "no subscriber is told by a receive
// whose fold raised". The others hold however subscribers are told. Four of those say what a
// layer above can count on: flushing before it delivers tells its own write first; a flush made
// by a subscriber has told its write when it returns; the driver's next run tells what a receive
// that raised left untold; and a driver that watches the document goes on watching it when a
// subscriber raises in its run.
//
// The block on the queue of own writes holds what a patched copy of the store showed no scenario
// was holding: each of its rules could be left out with every other scenario still met. The two
// blocks after it came from a later review: a write made while a call is under way, and three
// choices of that copy that neither a scenario nor the model held.
//
// NON-COVERAGE: a document computed from another signal or a store child, a setter that stores
// something else than it was given, `restore`, `seed`, `commitScope`, `emitOps` beyond that it
// tells at once and is refused while an envelope is being set, and every transport.

type Doc = { n: number; k: number; m: number };
type Mode = 'driver' | 'effect';
type Hit = (kind: string) => void;

const RED: ReadonlySet<string> = new Set<string>([]);

const BOTH: readonly Mode[] = ['driver', 'effect'];

function scenario(
  name: string,
  modes: readonly Mode[],
  body: (mode: Mode) => void,
): void {
  for (const mode of modes) {
    const full = `${mode} · ${name}`;
    (RED.has(full) ? it.fails : it)(full, () => body(mode));
  }
}

const stamp = (origin: string, p: number) => ({ origin, hlc: { p, l: 0 } });

const envelope = (
  origin: string,
  version: number,
  p: number,
  writes: readonly {
    readonly path: SyncOp['path'];
    readonly next: unknown;
    readonly cites?: SyncOp['cites'];
    readonly epoch?: number;
  }[],
): OpEnvelope => ({
  proto: OP_PROTO_VERSION,
  instance: 'g',
  origin,
  writer: `${origin}-writer`,
  version,
  hlc: { p, l: 0 },
  policyVersion: 0,
  ops: writes.map((w) => ({
    kind: 'set',
    path: w.path,
    next: w.next,
    cites: w.cites ?? [],
    epoch: w.epoch ?? 0,
  })),
});

/** The message of what `f` raised, or null. */
const attempt = (f: () => void): string | null => {
  try {
    f();
    return null;
  } catch (e) {
    return (e as Error).message;
  }
};

/** A refusal names the method that was called and says who may not call it. */
const expectRefusal = (raised: string | null, method: string): void => {
  expect(raised ?? 'nothing was raised').toContain(method);
  expect(raised).toContain('only asked for an answer');
};

const EMPTY = (): Doc => ({ n: 0, k: 0, m: 0 });

function replica<T extends object>(
  mode: Mode,
  initial: (hit: Hit) => T,
  opt: {
    readonly origin?: string;
    readonly onGap?: () => void;
    /** Runs before the replica is built, so that its watchers are told first. */
    readonly early?: (source: WritableSignal<T>, hit: Hit) => void;
    /** Handed what the replica's driver would run on every change of the document. */
    readonly driven?: (run: () => void) => void;
    /** Runs as the clock stamps an own write, and as the fold at `n` is called. */
    readonly onStamp?: () => void;
    readonly onFold?: () => void;
    /** Runs as the clock observes a stamp that came from elsewhere. */
    readonly onObserve?: () => void;
  } = {},
) {
  const armed = new Set<string>();
  const hit: Hit = (kind) => {
    if (armed.delete(kind)) throw new Error(`${kind} raised`);
  };
  const source = signal<T>(initial(hit), {
    equal: (a, b) => {
      hit('equal');
      return Object.is(a, b);
    },
  });
  opt.early?.(source, hit);
  const clock = createHlcClock(() => 100);
  // no `emissionFloor`: given one, the replica keeps no floors of its own
  const make = () =>
    opSync(source, {
      writer: opt.origin ?? 'me',
      origin: opt.origin ?? 'me',
      clock: {
        next: () => {
          opt.onStamp?.();
          return clock.next();
        },
        observe: (remote) => {
          opt.onObserve?.();
          clock.observe(remote);
        },
      },
      ...(mode === 'driver'
        ? {
            driver: (run: () => void) => {
              opt.driven?.(run);
              return { destroy: () => undefined };
            },
          }
        : {}),
      folds: [
        {
          path: 'n',
          fold: (siblings, ctx) => {
            hit('fold');
            opt.onFold?.();
            return defaultFold(siblings, ctx);
          },
        },
      ],
      onGap: () => opt.onGap?.(),
    });
  const sync = mode === 'driver' ? make() : TestBed.runInInjectionContext(make);
  // from here on the replica's own effects follow the document
  if (mode === 'effect') TestBed.tick();
  const sent: OpEnvelope[] = [];
  sync.subscribe((env) => {
    sent.push(env);
  });
  return {
    source,
    sync,
    sent,
    hit,
    arm: (...kinds: readonly string[]): void => {
      for (const kind of kinds) armed.add(kind);
    },
    disarm: (): void => armed.clear(),
    /** Path, value and cites of every write sent. */
    writes: () =>
      sent.flatMap((env) =>
        env.ops.map((op) => ({
          path: op.path.join('.'),
          next: op.kind === 'set' ? op.next : undefined,
          cites: op.cites,
        })),
      ),
    /** The live writes at a path, as origin and time. */
    live: (...path: string[]) =>
      sync.liveAt(path).map((s) => stamp(s.origin, s.hlc.p)),
    /** Everything that can be read once pending writes went out. */
    settled: () => {
      sync.flush();
      const snap = sync.snapshot();
      return {
        root: { ...snap.root },
        numbers: snap.wm,
        registers: [...snap.registers].sort((a, b) =>
          a.path.join('.') < b.path.join('.') ? -1 : 1,
        ),
        applied: sync.appliedFrontier(),
        floors: sync.floors(),
        behind: sync.behind(),
        sent: [...sent],
      };
    },
  };
}

/** What a peer that took these envelopes would hand over. */
function checkpoint(...envs: readonly OpEnvelope[]): OpSyncCheckpoint<Doc> {
  const peer = replica('driver', EMPTY, { origin: 'peer' });
  for (const env of envs) {
    peer.sync.receive(env);
    expect(peer.sync.watermark()[env.origin]).toBe(env.version);
  }
  return peer.sync.snapshot() as OpSyncCheckpoint<Doc>;
}

const R1 = envelope('r', 1, 10, [{ path: ['n'], next: 5 }]);
const R2 = envelope('r', 2, 20, [
  { path: ['n'], next: 7, cites: [stamp('r', 10)] },
]);

describe('receive when it is entered again: the real opSync', () => {
  scenario(
    'an envelope delivered by a subscriber of the own send, and the one being received, are both held and the number is the higher one',
    ['driver'],
    (mode) => {
      let gaps = 0;
      const r = replica(mode, EMPTY, { onGap: () => gaps++ });
      const first = envelope('r', 1, 10, [
        { path: ['k'], next: 3 },
        { path: ['n'], next: 5 },
      ]);
      let delivered = 0;
      r.sync.subscribe(() => {
        if (delivered++ === 0) r.sync.receive(R2);
      });
      r.source.update((d) => ({ ...d, m: 1 }));
      r.sync.receive(first);
      r.sync.flush();
      expect(delivered).toBe(1);
      expect(gaps).toBe(0);
      expect(r.sync.watermark()).toEqual({ me: 1, r: 2 });
      expect(r.live('k')).toEqual([stamp('r', 10)]);
      expect(r.live('n')).toEqual([stamp('r', 20)]);
      expect(r.source()).toEqual({ n: 7, k: 3, m: 1 });
      expect(r.writes()).toEqual([{ path: 'm', next: 1, cites: [] }]);
    },
  );

  scenario(
    'an envelope delivered by a subscriber of the own send tells no gap when the one being received fills it',
    ['driver'],
    (mode) => {
      let gaps = 0;
      const r = replica(mode, EMPTY, { onGap: () => gaps++ });
      r.sync.receive(R1);
      const third = envelope('r', 3, 30, [{ path: ['k'], next: 4 }]);
      let delivered = 0;
      r.sync.subscribe(() => {
        if (delivered++ === 0) r.sync.receive(third);
      });
      r.source.update((d) => ({ ...d, m: 1 }));
      r.sync.receive(R2);
      r.sync.flush();
      expect(delivered).toBe(1);
      expect(gaps).toBe(0);
      expect(r.sync.watermark()).toEqual({ me: 1, r: 3 });
      expect(r.source()).toEqual({ n: 7, k: 4, m: 1 });
    },
  );

  scenario(
    'a subscriber of the own send is told when the document already shows the envelope',
    ['driver'],
    (mode) => {
      const r = replica(mode, EMPTY);
      const shown: number[] = [];
      r.sync.subscribe(() => {
        shown.push(untracked(r.source).n);
      });
      r.source.update((d) => ({ ...d, m: 1 }));
      r.sync.receive(R1);
      expect(shown).toEqual([5]);
      expect(r.sync.watermark()).toEqual({ me: 1, r: 1 });
    },
  );

  scenario(
    'no subscriber is told by a receive whose fold raised, and the caller hears the fold',
    ['driver'],
    (mode) => {
      const r = replica(mode, EMPTY);
      let told = 0;
      r.sync.subscribe(() => {
        told++;
        throw new Error('subscriber raised');
      });
      r.source.update((d) => ({ ...d, m: 1 }));
      r.arm('fold');
      expect(attempt(() => r.sync.receive(R1))).toBe('fold raised');
      expect(told).toBe(0);
      expect(r.sync.watermark()).toEqual({ me: 1 });
      // the write is told with the next flush, once, and the envelope can still be delivered
      expect(attempt(() => r.sync.flush())).toBe('subscriber raised');
      expect(told).toBe(1);
      r.sync.receive(R1);
      expect(r.source()).toEqual({ n: 5, k: 0, m: 1 });
    },
  );

  scenario(
    'a second subscriber hears own writes in the order they were made when the first writes and flushes while it is told',
    BOTH,
    (mode) => {
      const r = replica(mode, EMPTY);
      let first = true;
      r.sync.subscribe(() => {
        if (!first) return;
        first = false;
        r.source.update((d) => ({ ...d, k: 2 }));
        r.sync.flush();
      });
      const heard: number[] = [];
      r.sync.subscribe((env) => {
        heard.push(env.version);
      });
      r.source.update((d) => ({ ...d, m: 1 }));
      r.sync.flush();
      expect(heard).toEqual([1, 2]);
    },
  );

  scenario(
    'a subscriber that writes and flushes has its write told before the flush returns',
    BOTH,
    (mode) => {
      const r = replica(mode, EMPTY);
      let first = true;
      let told: number[] = [];
      r.sync.subscribe(() => {
        if (!first) return;
        first = false;
        r.source.update((d) => ({ ...d, k: 2 }));
        r.sync.flush();
        told = r.sent.map((env) => env.version);
      });
      r.source.update((d) => ({ ...d, m: 1 }));
      r.sync.flush();
      expect(told).toEqual([1, 2]);
    },
  );

  scenario(
    'a flush made by a setter of the document sends nothing of the envelope as an own write',
    BOTH,
    (mode) => {
      const r = replica(mode, EMPTY);
      const plain = r.source.set.bind(r.source);
      r.source.set = (value) => {
        plain(value);
        r.sync.flush();
      };
      r.sync.receive(R1);
      r.sync.flush();
      expect(r.source().n).toBe(5);
      expect(r.writes()).toEqual([]);
    },
  );

  it('driver · a driver that watches the document goes on telling later writes after a subscriber raised in its run', async () => {
    const turns = async (): Promise<void> => {
      for (let i = 0; i < 4; i++) await Promise.resolve();
    };
    let queued = false;
    let watch: ReturnType<typeof createWatch> | undefined;
    const r = replica('driver', EMPTY, {
      driven: (run) => {
        watch = createWatch(
          run,
          () => {
            if (queued) return;
            queued = true;
            queueMicrotask(() => {
              queued = false;
              try {
                watch?.run();
              } catch {
                // the host reports it
              }
            });
          },
          true,
        );
        watch.notify();
      },
    });
    await turns();
    const heard: number[] = [];
    let raise = true;
    r.sync.subscribe((env) => {
      if (raise) {
        raise = false;
        throw new Error('subscriber raised');
      }
      heard.push(env.version);
    });
    // an own write, and a receive that does not happen: told inside, the subscriber raises
    // there; told after, the write stays queued and the driver's next run tells it and raises
    untracked(() => r.source.update((d) => ({ ...d, m: 1 })));
    r.arm('equal');
    expect(attempt(() => r.sync.receive(R1))).not.toBeNull();
    r.disarm();
    await turns();
    untracked(() => r.source.update((d) => ({ ...d, k: 2 })));
    await turns();
    expect(heard).toEqual([2]);
    watch?.destroy();
  });

  scenario(
    'a caller that flushes before it delivers has its own write told before the envelope is in the document',
    ['driver'],
    (mode) => {
      const r = replica(mode, EMPTY);
      const shown: number[] = [];
      r.sync.subscribe(() => {
        shown.push(untracked(r.source).n);
      });
      r.source.update((d) => ({ ...d, m: 1 }));
      r.sync.flush();
      r.sync.receive(R1);
      expect(shown).toEqual([0]);
      expect(r.writes()).toEqual([{ path: 'm', next: 1, cites: [] }]);
      expect(r.source()).toEqual({ n: 5, k: 0, m: 1 });
    },
  );

  scenario(
    'the next run of the driver tells an own write that a receive whose fold raised left untold',
    ['driver'],
    (mode) => {
      let run: () => void = () => undefined;
      const r = replica(mode, EMPTY, {
        driven: (f) => {
          run = f;
        },
      });
      r.source.update((d) => ({ ...d, m: 1 }));
      r.arm('fold');
      expect(attempt(() => r.sync.receive(R1))).toBe('fold raised');
      run();
      expect(r.writes()).toEqual([{ path: 'm', next: 1, cites: [] }]);
      // a run with nothing new tells nothing twice
      run();
      expect(r.sent).toHaveLength(1);
    },
  );

  scenario(
    'own writes reach a subscriber in the order they were made when it writes, delivers, writes again and flushes',
    ['driver'],
    (mode) => {
      const r = replica(mode, EMPTY);
      let first = true;
      r.sync.subscribe(() => {
        if (!first) return;
        first = false;
        r.source.update((d) => ({ ...d, k: 2 }));
        r.sync.receive(R2);
        r.source.update((d) => ({ ...d, m: 3 }));
        r.sync.flush();
      });
      r.source.update((d) => ({ ...d, m: 1 }));
      r.sync.receive(R1);
      r.sync.flush();
      expect(r.sent.map((env) => env.version)).toEqual([1, 2, 3]);
      expect(r.source()).toEqual({ n: 7, k: 2, m: 3 });
    },
  );

  scenario(
    'a write made by a subscriber of the own send cites only what the document showed it, and the document shows the fold',
    ['driver'],
    (mode) => {
      const r = replica(mode, EMPTY);
      const shown: number[] = [];
      r.sync.subscribe(() => {
        if (shown.length) return;
        shown.push(untracked(r.source).n);
        r.source.update((d) => ({ ...d, n: 8 }));
      });
      r.source.update((d) => ({ ...d, m: 1 }));
      r.sync.receive(R1);
      r.sync.flush();
      expect(shown).toHaveLength(1);
      // the write may be made before the envelope is in the document or after it, never in between
      expect(r.writes()).toEqual([
        { path: 'm', next: 1, cites: [] },
        { path: 'n', next: 8, cites: shown[0] === 5 ? [stamp('r', 10)] : [] },
      ]);
      const folded = defaultFold(r.sync.liveAt(['n']), { path: ['n'] });
      expect(folded).toMatchObject({ kind: 'set', value: 8 });
      expect(r.source()).toEqual({ n: 8, k: 0, m: 1 });
    },
  );

  scenario(
    'a gap callback that hydrates does not have its number lowered by the envelope that told it',
    BOTH,
    (mode) => {
      const upTo = (last: number): OpEnvelope[] =>
        Array.from({ length: last }, (_, i) =>
          envelope('r', i + 1, (i + 1) * 10, [{ path: ['n'], next: i + 1 }]),
        );
      const all = upTo(5);
      const state = checkpoint(...all);
      let gaps = 0;
      const r = replica(mode, EMPTY, {
        onGap: () => {
          if (gaps++ === 0) r.sync.hydrate(state);
        },
      });
      r.sync.receive(all[0]);
      r.sync.receive(all[2]);
      expect(gaps).toBe(1);
      expect(r.sync.watermark()['r']).toBe(5);
      expect(r.live('n')).toEqual([stamp('r', 50)]);
      expect(r.source().n).toBe(5);
    },
  );

  scenario(
    'a gap callback that delivers a later envelope leaves the replica as the two taken in turn',
    BOTH,
    (mode) => {
      const one = envelope('r', 1, 10, [{ path: ['k'], next: 1 }]);
      const three = envelope('r', 3, 30, [{ path: ['m'], next: 3 }]);
      const four = envelope('r', 4, 40, [{ path: ['n'], next: 4 }]);
      let gaps = 0;
      const r = replica(mode, EMPTY, {
        onGap: () => {
          if (gaps++ === 0) r.sync.receive(four);
        },
      });
      r.sync.receive(one);
      r.sync.receive(three);
      // in turn the later one comes first, and the one that told the gap is then covered
      const turn = replica(mode, EMPTY);
      for (const env of [one, four, three]) turn.sync.receive(env);
      expect(r.sync.watermark()['r']).toBe(4);
      expect(r.sync.watermark()).toEqual(turn.sync.watermark());
      expect(r.source()).toEqual(turn.source());
    },
  );

  scenario(
    'a gap callback that delivers the missing envelope leaves both held',
    BOTH,
    (mode) => {
      const one = envelope('r', 1, 10, [{ path: ['k'], next: 1 }]);
      const two = envelope('r', 2, 20, [{ path: ['m'], next: 2 }]);
      const three = envelope('r', 3, 30, [{ path: ['n'], next: 3 }]);
      let gaps = 0;
      const r = replica(mode, EMPTY, {
        onGap: () => {
          if (gaps++ === 0) r.sync.receive(two);
        },
      });
      r.sync.receive(one);
      r.sync.receive(three);
      expect(gaps).toBe(1);
      expect(r.sync.watermark()['r']).toBe(3);
      expect(r.source().m).toBe(2);
      expect(r.source().n).toBe(3);
    },
  );
});

describe('receive when something raises, at its edges: the real opSync', () => {
  scenario(
    'when a watcher of the document and a watcher of behind both raise, the first raise is heard, the envelope is held and nothing is sent',
    BOTH,
    (mode) => {
      const r = replica(mode, EMPTY, {
        early: (source, hit) =>
          createWatch(
            () => void source(),
            () => hit('document watcher'),
            true,
          ).run(),
      });
      createWatch(
        () => void r.sync.behind(),
        () => r.hit('behind watcher'),
        true,
      ).run();
      r.arm('document watcher', 'behind watcher');
      expect(attempt(() => r.sync.receive(R1))).toBe('document watcher raised');
      r.disarm();
      expect(r.source().n).toBe(5);
      expect(r.sync.watermark()).toEqual({ r: 1 });
      expect(r.live('n')).toEqual([stamp('r', 10)]);
      r.sync.flush();
      expect(r.writes()).toEqual([]);
    },
  );

  scenario(
    'an own write left on the queue is told although a watcher of behind raises as it leaves the queue',
    BOTH,
    (mode) => {
      const r = replica(mode, EMPTY);
      const watch = createWatch(
        () => void r.sync.behind(),
        () => r.hit('behind watcher'),
        true,
      );
      r.source.update((d) => ({ ...d, m: 1 }));
      r.arm('fold');
      expect(attempt(() => r.sync.receive(R1))).toBe('fold raised');
      r.disarm();
      // the watcher has looked since: the next change of what `behind` reads tells it
      watch.run();
      r.arm('behind watcher');
      attempt(() => r.sync.flush());
      r.disarm();
      watch.run();
      r.sync.flush();
      expect(r.writes()).toEqual([{ path: 'm', next: 1, cites: [] }]);
    },
  );

  scenario(
    'when building the next document raises, the envelope has not happened and a second delivery takes it',
    BOTH,
    (mode) => {
      const nested = (hit: Hit) => ({
        a: {
          n: 0,
          get g() {
            hit('getter');
            return 1;
          },
        },
      });
      const env = envelope('r', 1, 10, [{ path: ['a', 'n'], next: 5 }]);
      const run = replica(mode, nested);
      const clean = replica(mode, nested);
      clean.sync.receive(env);
      run.arm('getter');
      expect(attempt(() => run.sync.receive(env))).toBe('getter raised');
      expect(run.sync.watermark()).toEqual({});
      expect(run.sync.appliedFrontier()).toEqual({});
      expect(run.live('a', 'n')).toEqual([]);
      expect(run.source().a.n).toBe(0);
      run.sync.receive(env);
      expect(run.source().a.n).toBe(5);
      expect(run.settled()).toEqual(clean.settled());
    },
  );

  scenario(
    'an envelope the document refused, at a path that already shows a write of another origin, is shown after a second delivery',
    BOTH,
    (mode) => {
      const env = envelope('r', 1, 20, [{ path: ['n'], next: 7 }]);
      const prepared = () => {
        const r = replica(mode, EMPTY);
        r.sync.receive(envelope('q', 1, 15, [{ path: ['n'], next: 6 }]));
        return r;
      };
      const run = prepared();
      const clean = prepared();
      clean.sync.receive(env);
      run.arm('equal');
      expect(attempt(() => run.sync.receive(env))).toBe('equal raised');
      expect(run.source().n).toBe(6);
      run.sync.receive(env);
      expect(run.source().n).toBe(7);
      expect(run.settled()).toEqual(clean.settled());
    },
  );
});

describe('an own write after a call that did not happen: the real opSync', () => {
  /** Commits over a frontier, the way a synced fork does; returns what was sent and what is live. */
  const commitOver = (
    r: ReturnType<typeof replica<Doc>>,
    frontier: ReturnType<typeof r.sync.captureFrontier>,
  ) => {
    r.sync.commitScope(frontier, () =>
      r.source.update((d) => ({ ...d, n: 100 })),
    );
    return { writes: r.writes(), live: r.live('n') };
  };

  scenario(
    'a scoped write after a receive whose fold raised cites what it cites when that receive never came',
    BOTH,
    (mode) => {
      const committed = (fails: boolean) => {
        const r = replica(mode, EMPTY);
        r.sync.receive(R1);
        const frontier = r.sync.captureFrontier();
        if (fails) {
          r.arm('fold');
          expect(attempt(() => r.sync.receive(R2))).toBe('fold raised');
        }
        return commitOver(r, frontier);
      };
      const control = committed(false);
      expect(control.writes).toEqual([
        { path: 'n', next: 100, cites: [stamp('r', 10)] },
      ]);
      const after = committed(true);
      expect(after.writes).toEqual(control.writes);
      expect(after.live).toEqual(control.live);
    },
  );

  scenario(
    'a scoped write after a hydrate the document refused cites what it cites when that hydrate never came',
    BOTH,
    (mode) => {
      const q = envelope('q', 1, 5, [{ path: ['n'], next: 1 }]);
      const state = checkpoint(q, R1);
      const committed = (fails: boolean) => {
        const r = replica(mode, EMPTY);
        r.sync.receive(q);
        const frontier = r.sync.captureFrontier();
        r.sync.receive(R1);
        if (fails) {
          r.arm('equal');
          expect(attempt(() => r.sync.hydrate(state))).toBe('equal raised');
        }
        return commitOver(r, frontier);
      };
      const control = committed(false);
      expect(control.writes).toEqual([
        { path: 'n', next: 100, cites: [stamp('q', 5)] },
      ]);
      const after = committed(true);
      expect(after.writes).toEqual(control.writes);
      expect(after.live).toEqual(control.live);
    },
  );

  scenario(
    'an own write after a hydrate the document refused carries the epoch it carries when that hydrate never came',
    BOTH,
    (mode) => {
      // the checkpoint holds an earlier write of this very replica, at a raised epoch
      const state = checkpoint(
        envelope('me', 1, 10, [{ path: ['n'], next: 5, epoch: 3 }]),
      );
      const written = (fails: boolean) => {
        const r = replica(mode, EMPTY);
        if (fails) {
          r.arm('equal');
          expect(attempt(() => r.sync.hydrate(state))).toBe('equal raised');
        }
        r.source.update((d) => ({ ...d, n: 9 }));
        r.sync.flush();
        return {
          epochs: r.sent.map((env) => env.ops.map((op) => op.epoch)),
          floors: r.sync.floors(),
        };
      };
      const control = written(false);
      expect(control).toEqual({ epochs: [[0]], floors: [] });
      const after = written(true);
      expect(after.epochs).toEqual(control.epochs);
      expect(after.floors).toEqual(control.floors);
    },
  );
});

describe('hydrate and an own write that is still pending: the real opSync', () => {
  scenario(
    'a hydrate called by a subscriber while an own write is being told keeps that write',
    BOTH,
    (mode) => {
      const r = replica(mode, EMPTY);
      const state = checkpoint(R1);
      const tail: OpEnvelope[] = [];
      let first = true;
      // told before the one that keeps the tail: the write is off the queue and in no tail yet
      r.sync.subscribe(() => {
        if (!first) return;
        first = false;
        r.sync.hydrate(state, [...tail]);
      });
      r.sync.subscribe((env) => {
        tail.push(env);
      });
      r.source.update((d) => ({ ...d, m: 1 }));
      r.sync.flush();
      r.sync.flush();
      expect(tail.map((env) => env.version)).toEqual([1]);
      expect(r.source().n).toBe(5);
      expect(r.live('m')).toHaveLength(1);
      expect(r.source().m).toBe(1);
    },
  );

  scenario(
    'a hydrate given the tail the caller had collected keeps an own write that was not sent yet',
    BOTH,
    (mode) => {
      const r = replica(mode, EMPTY);
      r.source.update((d) => ({ ...d, m: 1 }));
      // the caller's outbox as it stood before the call: this write is not in it
      r.sync.hydrate(checkpoint(R1), []);
      r.sync.flush();
      expect(r.writes()).toEqual([{ path: 'm', next: 1, cites: [] }]);
      expect(r.live('m')).toHaveLength(1);
      expect(r.source()).toEqual({ n: 5, k: 0, m: 1 });
    },
  );

  scenario(
    'an envelope that a subscriber delivers when a hydrate tells it of the own write is held after the hydrate',
    BOTH,
    (mode) => {
      const r = replica(mode, EMPTY);
      const q1 = envelope('q', 1, 15, [{ path: ['k'], next: 6 }]);
      let delivered = 0;
      r.sync.subscribe(() => {
        if (delivered++ === 0) r.sync.receive(q1);
      });
      r.source.update((d) => ({ ...d, m: 1 }));
      r.sync.hydrate(checkpoint(R1));
      r.sync.flush();
      expect(delivered).toBe(1);
      expect(r.sync.watermark()).toEqual({ me: 1, r: 1, q: 1 });
      expect(r.live('k')).toEqual([stamp('q', 15)]);
      expect(r.source()).toEqual({ n: 5, k: 6, m: 1 });
    },
  );

  // two guards, met today: the model cannot hold either, since its registers never drop a write
  // and its tails are always the replica's own
  const later = (
    a: { readonly p: number; readonly l: number },
    b: { readonly p: number; readonly l: number },
  ): boolean => a.p > b.p || (a.p === b.p && a.l > b.l);

  scenario(
    'an own write after a hydrate is stamped later than everything the checkpoint cites',
    BOTH,
    (mode) => {
      const r = replica(mode, EMPTY);
      const state = checkpoint(R1);
      // a citation of a write the checkpoint no longer holds, later than all it holds
      const cited = { p: 500, l: 0 };
      r.sync.hydrate({
        ...state,
        registers: state.registers.map((reg) => ({
          ...reg,
          water: { ...reg.water, q: cited },
        })),
      });
      r.source.update((d) => ({ ...d, k: 9 }));
      r.sync.flush();
      expect(r.sent).toHaveLength(1);
      expect(later(r.sent[0].hlc, cited)).toBe(true);
    },
  );

  scenario(
    'a replica given the tail of an earlier one of its origin goes on from it: a new version and a later stamp',
    BOTH,
    (mode) => {
      const earlier = replica(mode, EMPTY);
      earlier.source.update((d) => ({ ...d, m: 1 }));
      earlier.sync.flush();
      earlier.source.update((d) => ({ ...d, k: 2 }));
      earlier.sync.flush();
      expect(earlier.sent.map((env) => env.version)).toEqual([1, 2]);
      const r = replica(mode, EMPTY);
      r.sync.hydrate(checkpoint(R1), [...earlier.sent]);
      expect(r.sync.watermark()['me']).toBe(2);
      expect(r.source()).toEqual({ n: 5, k: 2, m: 1 });
      r.source.update((d) => ({ ...d, k: 3 }));
      r.sync.flush();
      expect(r.sent.map((env) => env.version)).toEqual([3]);
      expect(earlier.sent.every((env) => later(r.sent[0].hlc, env.hlc))).toBe(
        true,
      );
      expect(r.source().k).toBe(3);
    },
  );
});

describe('the queue of own writes, the clock and the end of a step: the real opSync', () => {
  scenario(
    'after a subscriber raised on one own write, the one behind it is told by the next flush',
    BOTH,
    (mode) => {
      const r = replica(mode, EMPTY);
      // two own writes, each left untold by a receive whose fold raised
      r.source.update((d) => ({ ...d, m: 1 }));
      r.arm('fold');
      expect(attempt(() => r.sync.receive(R1))).toBe('fold raised');
      r.source.update((d) => ({ ...d, m: 2 }));
      r.arm('fold');
      expect(attempt(() => r.sync.receive(R1))).toBe('fold raised');
      r.disarm();
      const heard: number[] = [];
      let raises = true;
      r.sync.subscribe((env) => {
        if (raises) {
          raises = false;
          throw new Error('subscriber raised');
        }
        heard.push(env.version);
      });
      expect(attempt(() => r.sync.flush())).toBe('subscriber raised');
      r.sync.flush();
      expect(heard).toEqual([2]);
    },
  );

  scenario(
    'when a subscriber raises and a watcher of behind raises as that write leaves the queue, the caller hears the subscriber',
    BOTH,
    (mode) => {
      const r = replica(mode, EMPTY);
      const watch = createWatch(
        () => void r.sync.behind(),
        () => r.hit('behind watcher'),
        true,
      );
      r.source.update((d) => ({ ...d, m: 1 }));
      r.sync.subscribe(() => {
        // the watcher has looked: the next change of what `behind` reads tells it
        watch.run();
        r.arm('behind watcher');
        throw new Error('subscriber raised');
      });
      expect(attempt(() => r.sync.flush())).toBe('subscriber raised');
      r.disarm();
    },
  );

  scenario(
    'a flush made by the gap callback tells nobody before the receive has ended',
    BOTH,
    (mode) => {
      let inGap = -1;
      const r = replica(mode, EMPTY, {
        onGap: () => {
          r.source.update((d) => ({ ...d, m: 1 }));
          r.sync.flush();
          inGap = r.sent.length;
        },
      });
      r.sync.receive(envelope('r', 1, 10, [{ path: ['k'], next: 1 }]));
      r.sync.receive(envelope('r', 3, 30, [{ path: ['k'], next: 3 }]));
      r.sync.flush();
      expect(inGap).toBe(0);
      expect(r.writes()).toEqual([{ path: 'm', next: 1, cites: [] }]);
    },
  );

  scenario(
    'a hydrate called by a subscriber that has flushed keeps the write it is still being told of',
    BOTH,
    (mode) => {
      const r = replica(mode, EMPTY);
      const state = checkpoint(R1);
      let first = true;
      r.sync.subscribe(() => {
        if (!first) return;
        first = false;
        // the flush tells the subscriber after this one, and this one is still at the write
        r.sync.flush();
        r.sync.hydrate(state, []);
      });
      r.sync.subscribe(() => undefined);
      r.source.update((d) => ({ ...d, m: 1 }));
      r.sync.flush();
      r.sync.flush();
      expect(r.source().n).toBe(5);
      expect(r.live('m')).toHaveLength(1);
      expect(r.source().m).toBe(1);
    },
  );

  scenario(
    'a write made while the own write is stamped is sent before the envelope is folded and does not cite it',
    BOTH,
    (mode) => {
      let wrote = false;
      const r = replica(mode, EMPTY, {
        onStamp: () => {
          if (wrote) return;
          wrote = true;
          r.source.update((d) => ({ ...d, n: 8 }));
        },
      });
      r.source.update((d) => ({ ...d, m: 1 }));
      r.sync.receive(R1);
      r.sync.flush();
      expect(r.writes()).toEqual([
        { path: 'm', next: 1, cites: [] },
        { path: 'n', next: 8, cites: [] },
      ]);
      // the own write and the envelope's are two live writes, and the later stamp is shown
      expect(r.live('n')).toHaveLength(2);
      expect(r.source().n).toBe(8);
    },
  );

  scenario(
    'a hydrate from an older checkpoint takes the number down with the state, and a second delivery is taken',
    BOTH,
    (mode) => {
      const r = replica(mode, EMPTY);
      const turn = replica(mode, EMPTY);
      for (const env of [R1, R2]) turn.sync.receive(env);
      r.sync.receive(R1);
      r.sync.receive(R2);
      r.sync.hydrate(checkpoint(R1));
      expect(r.sync.watermark()['r']).toBe(1);
      r.sync.receive(R2);
      expect(r.sync.watermark()['r']).toBe(2);
      expect(r.sync.liveUnder([])).toEqual(turn.sync.liveUnder([]));
    },
  );

  scenario(
    'a watcher of behind that is told when the baseline moves finds the number written',
    BOTH,
    (mode) => {
      const r = replica(mode, EMPTY, {
        early: (source, hit) =>
          createWatch(
            () => void source(),
            () => hit('document watcher'),
            true,
          ).run(),
      });
      const seen: (number | undefined)[] = [];
      createWatch(
        () => void r.sync.behind(),
        () => {
          seen.push(r.sync.watermark()['r']);
        },
        true,
      ).run();
      // the document's watcher raises and cuts the telling short: `behind` hears of the envelope
      // only when the baseline moves
      r.arm('document watcher');
      expect(attempt(() => r.sync.receive(R1))).toBe('document watcher raised');
      expect(seen).toEqual([1]);
    },
  );

  scenario(
    'an own emission made by a setter of the document while an envelope is being set sends nothing of the envelope as an own write',
    BOTH,
    (mode) => {
      const r = replica(mode, EMPTY);
      const plain = r.source.set.bind(r.source);
      r.source.set = (value) => {
        plain(value);
        r.sync.emitOps([{ kind: 'set', path: ['m'], next: 4 }]);
      };
      attempt(() => r.sync.receive(R1));
      r.source.set = plain;
      r.sync.flush();
      expect(r.source().n).toBe(5);
      expect(r.sync.watermark()['r']).toBe(1);
      expect(r.writes().filter((w) => w.path === 'n')).toEqual([]);
    },
  );

  scenario(
    'an own write that waited is told before a newer one is stamped',
    BOTH,
    (mode) => {
      const r = replica(mode, EMPTY);
      const stampedWhenTold: (number | undefined)[] = [];
      r.sync.subscribe(() => {
        stampedWhenTold.push(r.sync.watermark()['me']);
      });
      r.source.update((d) => ({ ...d, m: 1 }));
      r.arm('fold');
      expect(attempt(() => r.sync.receive(R1))).toBe('fold raised');
      r.source.update((d) => ({ ...d, m: 2 }));
      r.sync.flush();
      expect(stampedWhenTold).toEqual([1, 2]);
    },
  );

  scenario(
    'without a driver a receive leaves the own write it took up to the next tick',
    ['effect'],
    (mode) => {
      const r = replica(mode, EMPTY);
      r.source.update((d) => ({ ...d, m: 1 }));
      r.sync.receive(R1);
      expect(r.sent).toHaveLength(0);
      expect(r.sync.behind()).toBe(true);
      TestBed.tick();
      expect(r.writes()).toEqual([{ path: 'm', next: 1, cites: [] }]);
      expect(r.sync.behind()).toBe(false);
    },
  );

  scenario(
    'the next tick tells an own write that a receive whose fold raised left untold',
    ['effect'],
    (mode) => {
      const r = replica(mode, EMPTY);
      r.source.update((d) => ({ ...d, m: 1 }));
      r.arm('fold');
      expect(attempt(() => r.sync.receive(R1))).toBe('fold raised');
      expect(r.sent).toHaveLength(0);
      TestBed.tick();
      expect(r.writes()).toEqual([{ path: 'm', next: 1, cites: [] }]);
    },
  );

  scenario(
    'a tick inside the gap callback leaves the own write to the tick after the receive',
    ['effect'],
    (mode) => {
      // the replica's own effect runs inside the receive, where it tells nobody: the receive
      // has to leave it due again
      const r = replica(mode, EMPTY, { onGap: () => TestBed.tick() });
      r.sync.receive(R1);
      TestBed.tick();
      r.source.update((d) => ({ ...d, m: 1 }));
      r.sync.receive(envelope('r', 3, 30, [{ path: ['k'], next: 3 }]));
      expect(r.sent).toHaveLength(0);
      TestBed.tick();
      expect(r.writes()).toEqual([{ path: 'm', next: 1, cites: [] }]);
      expect(r.sync.behind()).toBe(false);
    },
  );
});

describe('a write made while a call is under way: the real opSync', () => {
  const settle = (r: ReturnType<typeof replica<Doc>>, mode: Mode): void => {
    r.sync.flush();
    if (mode === 'effect') TestBed.tick();
    r.sync.flush();
  };

  scenario(
    'a write that a watcher of behind makes while a hydrate takes up the own write is kept and shown',
    BOTH,
    (mode) => {
      const r = replica(mode, EMPTY);
      const state = checkpoint(R1);
      let armed = false;
      const watch = createWatch(
        () => void r.sync.behind(),
        () => {
          if (!armed) return;
          armed = false;
          r.source.update((d) => ({ ...d, k: 77 }));
        },
        false,
      );
      r.source.update((d) => ({ ...d, m: 1 }));
      // the watcher has looked: the next change of what `behind` reads tells it
      watch.notify();
      watch.run();
      armed = true;
      r.sync.hydrate(state);
      settle(r, mode);
      expect(armed).toBe(false);
      expect(r.source()).toEqual({ n: 5, k: 77, m: 1 });
      expect(
        r
          .writes()
          .filter((w) => w.path === 'k')
          .map((w) => w.next),
      ).toEqual([77]);
    },
  );

  scenario(
    'a write the clock makes as a hydrate observes is kept and shown',
    BOTH,
    (mode) => {
      let on = false;
      const r = replica(mode, EMPTY, {
        onObserve: () => {
          if (!on) return;
          on = false;
          r.source.update((d) => ({ ...d, k: 77 }));
        },
      });
      const state = checkpoint(R1);
      on = true;
      r.sync.hydrate(state);
      settle(r, mode);
      expect(on).toBe(false);
      expect(r.source()).toEqual({ n: 5, k: 77, m: 0 });
      expect(
        r
          .writes()
          .filter((w) => w.path === 'k')
          .map((w) => w.next),
      ).toEqual([77]);
    },
  );

  scenario(
    "a write the clock makes to the envelope's path as a receive observes is shown, as the registers hold it",
    BOTH,
    (mode) => {
      let on = true;
      const r = replica(mode, EMPTY, {
        onObserve: () => {
          if (!on) return;
          on = false;
          r.source.update((d) => ({ ...d, n: 77 }));
        },
      });
      r.sync.receive(R1);
      settle(r, mode);
      // the own write is stamped later than the envelope, so it is what the register folds to
      expect(
        r
          .writes()
          .filter((w) => w.path === 'n')
          .map((w) => w.next),
      ).toEqual([77]);
      expect(r.source().n).toBe(77);
    },
  );
});

describe('three choices that no scenario was holding: the real opSync', () => {
  scenario(
    'without a driver, an own write made while an older one waits for the tick is told after it',
    ['effect'],
    (mode) => {
      const r = replica(mode, EMPTY);
      r.source.update((d) => ({ ...d, m: 1 }));
      r.sync.receive(R1);
      expect(r.sent).toHaveLength(0);
      r.source.update((d) => ({ ...d, k: 2 }));
      expect(r.sent).toHaveLength(0);
      TestBed.tick();
      expect(r.writes().map((w) => w.path)).toEqual(['m', 'k']);
      expect(r.sent.map((env) => env.version)).toEqual([1, 2]);
    },
  );

  const q1 = envelope('q', 1, 15, [{ path: ['k'], next: 6 }]);
  const INSIDE: readonly (readonly [
    string,
    (r: ReturnType<typeof replica<Doc>>, state: OpSyncCheckpoint<Doc>) => void,
  ])[] = [
    ['receive', (r) => r.sync.receive(q1)],
    ['hydrate', (r, state) => r.sync.hydrate(state)],
    [
      'override',
      (r) => r.sync.override(() => r.source.update((d) => ({ ...d, k: 9 }))),
    ],
  ];
  for (const [name, call] of INSIDE)
    scenario(
      `a call to ${name} made by a fold while an envelope is being folded is refused by name, and the envelope has not happened`,
      BOTH,
      (mode) => {
        const state = checkpoint(q1);
        let on = true;
        const r = replica(mode, EMPTY, {
          onFold: () => {
            if (!on) return;
            on = false;
            call(r, state);
          },
        });
        const raised = attempt(() => r.sync.receive(R1));
        expect(on).toBe(false);
        expectRefusal(raised, name);
        expect(r.sync.watermark()['r']).toBeUndefined();
        expect(r.source()).toEqual(EMPTY());
        r.sync.receive(R1);
        expect(r.sync.watermark()['r']).toBe(1);
        expect(r.source().n).toBe(5);
      },
    );

  scenario(
    'an own emission made outside a receive is told before the call returns',
    BOTH,
    (mode) => {
      const r = replica(mode, EMPTY);
      r.sync.emitOps([{ kind: 'set', path: ['m'], next: 4 }]);
      expect(r.writes().map((w) => w.path)).toEqual(['m']);
      r.sync.override(() => r.source.update((d) => ({ ...d, k: 5 })));
      expect(r.writes().map((w) => w.path)).toEqual(['m', 'k']);
      expect(r.source()).toEqual({ n: 0, k: 5, m: 4 });
    },
  );
});
