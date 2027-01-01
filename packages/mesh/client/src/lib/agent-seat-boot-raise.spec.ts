/**
 * Pins that a seat's start begins a session or ends the seat. A raise of anything the start asks
 * (`emit.added`, the write policy) ends it `ejected` with the reason
 * `'boot'`: reported once, told once, nothing left running, and what was written reads outstanding.
 * A seat that code the start asked has closed builds nothing more. Each script also runs with
 * nothing raising.
 *
 * A seat's journal is held in memory and restores nothing, so no pin here has a stored tail.
 */
import { createRelay } from '@mmstack/mesh-protocol';
import { agentSeat } from './agent-seat';
import { directTransport, type MeshTransportFactory } from './transport';

type Doc = { title: string; items: Record<string, { n: number }> };

const settle = async (): Promise<void> => {
  for (let k = 0; k < 3; k++) {
    for (let i = 0; i < 20; i++) await Promise.resolve();
    await new Promise<void>((r) => setTimeout(r, 0));
  }
};

const watched = (p: Promise<void>): { now: string } => {
  const out = { now: 'pending' };
  p.then(
    () => (out.now = 'resolved'),
    (e: Error) => (out.now = e.message),
  );
  return out;
};

type Listen = (event: string, cb: (reason: unknown) => void) => void;
const node = (globalThis as unknown as { process: { on: Listen; off: Listen } })
  .process;

let reported: string[] = [];
let unhandled: string[] = [];
let undo: (() => void)[] = [];

beforeEach(() => {
  reported = [];
  unhandled = [];
  const seen: string[] = unhandled;
  const on = (e: unknown): void => void seen.push((e as Error).message);
  node.on('unhandledRejection', on);
  const g = globalThis as { reportError?: (e: unknown) => void };
  const prev = Object.getOwnPropertyDescriptor(g, 'reportError');
  Object.defineProperty(g, 'reportError', {
    configurable: true,
    writable: true,
    value: (e: unknown) => void reported.push((e as Error).message),
  });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  undo = [
    () => node.off('unhandledRejection', on),
    () => {
      if (prev) Object.defineProperty(g, 'reportError', prev);
      else delete g.reportError;
    },
    () => warn.mockRestore(),
  ];
});
afterEach(() => undo.forEach((f) => f()));

const raise = (what: string) => (): never => {
  throw new Error(`${what} raised`);
};

function world() {
  const relay = createRelay();
  const on = {
    added: undefined as (() => void) | undefined,
    canWrite: undefined as (() => boolean | void) | undefined,
    onMessage: undefined as (() => void) | undefined,
    eject: undefined as (() => void) | undefined,
  };
  const count = { asked: 0, open: 0 };
  const ejects: string[] = [];
  const base = directTransport(relay, { writer: 'a' });
  const transport: MeshTransportFactory = () => {
    const t = base();
    count.open++;
    return {
      send: (m) => t.send(m),
      onMessage: (cb) => {
        on.onMessage?.();
        return t.onMessage(cb);
      },
      onClose: (cb) => t.onClose(cb),
      close: () => {
        count.open--;
        t.close();
      },
    };
  };
  const seat = agentSeat<Doc>(
    { title: 'init', items: {} },
    {
      room: 'c',
      writer: 'a',
      transport,
      emit: {
        added: () => {
          count.asked++;
          on.added?.();
          return 'whole';
        },
      },
      policy: { canWrite: () => on.canWrite?.() ?? true },
      onEject: (reason) => {
        ejects.push(reason);
        on.eject?.();
      },
    },
  );
  const put = (key: string): void =>
    seat.doc.items.set({ ...seat.snapshot().items, [key]: { n: 1 } });
  return { seat, on, count, ejects, put };
}

type World = ReturnType<typeof world>;

/** Starts a seat, lets the armed code do its work, and answers what the seat then shows. */
async function run(arm: (w: World) => void, held = true) {
  const w = world();
  const early = watched(w.seat.whenAcked());
  if (held) w.put('held');
  arm(w);
  await settle();
  Object.assign(w.on, {
    added: undefined,
    canWrite: undefined,
    onMessage: undefined,
  });
  const late = watched(w.seat.whenAcked());
  await settle();
  const asked = w.count.asked;
  const shown = {
    status: w.seat.status(),
    ejects: [...w.ejects],
    reported: [...reported],
    acked: w.seat.acked(),
    early: early.now,
    late: late.now,
    stable: w.seat.stableSnapshot() !== null,
    open: w.count.open,
  };
  w.put('later');
  await settle();
  return {
    w,
    out: {
      ...shown,
      ackedAfter: w.seat.acked(),
      watched: w.count.asked > asked,
      unhandled: [...unhandled],
    },
  };
}

const LIVE = {
  status: 'live',
  ejects: [],
  reported: [],
  acked: true,
  early: 'resolved',
  late: 'resolved',
  stable: true,
  open: 1,
  ackedAfter: true,
  watched: true,
  unhandled: [],
};
const ended = (raised: string) => ({
  status: 'ejected',
  ejects: ['boot'],
  reported: [raised],
  acked: false,
  early: 'boot',
  late: 'boot',
  stable: false,
  open: 0,
  ackedAfter: false,
  watched: false,
  unhandled: [] as string[],
});
const CLOSED = {
  ...ended(''),
  status: 'closed',
  ejects: [],
  reported: [],
  early: 'closed',
  late: 'closed',
};

const RAISES: Record<
  string,
  { arm: (w: World) => void; raised: string; held?: boolean }
> = {
  'emit.added always raises': {
    arm: (w) => (w.on.added = raise('added')),
    raised: 'added raised',
  },
};

describe('agentSeat: a start begins a session or ends the seat', () => {
  for (const [name, { arm, raised, held }] of Object.entries(RAISES)) {
    it(`${name}: ended 'boot', reported once, nothing left running`, async () => {
      const { out, w } = await run(arm, held);
      expect(out).toEqual(ended(raised));
      const cleared = watched(w.seat.clearOutbox());
      w.seat.close();
      await settle();
      expect({
        cleared: cleared.now,
        status: w.seat.status(),
        acked: w.seat.acked(),
        ejects: w.ejects,
      }).toEqual({
        cleared: 'boot',
        status: 'ejected',
        acked: false,
        ejects: ['boot'],
      });
    });

    it(`${name}: a clear asked before the start rejects 'boot', and an onEject that calls close() leaves the same ending`, async () => {
      let clear = { now: 'not asked' };
      const { out } = await run((w) => {
        clear = watched(w.seat.clearOutbox());
        w.on.eject = () => w.seat.close();
        arm(w);
      }, held);
      // with a clear waiting the start does not connect, so a transport is never asked
      if (name.startsWith('the transport')) {
        expect(clear.now).toBe('resolved');
        return;
      }
      expect(out).toEqual(ended(raised));
      expect(clear.now).toBe('boot');
    });
  }

  // a rule that raises has not answered: the relay judges the write
  it('the policy raises on a held write: live and in the room, and the raise is reported', async () => {
    const { out, w } = await run(
      (w) => (w.on.canWrite = raise('policy')),
      true,
    );
    expect(new Set(out.reported)).toEqual(new Set(['policy raised']));
    expect({ ...out, reported: [] }).toEqual({ ...LIVE, reported: [] });
    w.seat.close();
  });

  it("the transport's onMessage raises once: reported, and the next connection is live", async () => {
    const { out, w } = await run(
      (w) =>
        (w.on.onMessage = () => {
          w.on.onMessage = undefined;
          raise('onMessage')();
        }),
      true,
    );
    expect(out).toMatchObject({
      status: 'reconnecting',
      reported: ['onMessage raised'],
    });
    await vi.waitFor(() => expect(w.seat.status()).toBe('live'), 5_000);
    await w.seat.whenAcked();
    expect(w.seat.acked()).toBe(true);
    w.seat.close();
  });

  for (const held of [true, false])
    it(`control, nothing raises, ${held ? 'a write' : 'nothing'} held: live`, async () => {
      const { out, w } = await run(() => undefined, held);
      expect(out).toEqual(LIVE);
      w.seat.close();
    });
});

describe('agentSeat: a start closed by the code it asks builds nothing more', () => {
  it('emit.added closes as the held writes are taken: they read outstanding', async () => {
    const { out } = await run((w) => (w.on.added = () => w.seat.close()));
    expect(out).toEqual(CLOSED);
  });

  it('emit.added closes and then raises: closed stands, and the raise is reported', async () => {
    const { out } = await run((w) => {
      w.on.added = () => {
        w.seat.close();
        raise('added')();
      };
    });
    expect(out).toEqual({ ...CLOSED, reported: ['added raised'] });
  });

  for (const [name, answer] of [
    ['allows it', () => true],
    ['refuses it', () => false],
    ['raises', raise('policy')],
  ] as const)
    it(`the policy closes on a held write and ${name}: the write reads outstanding`, async () => {
      const { out } = await run((w) => {
        w.on.canWrite = () => {
          w.seat.close();
          return answer();
        };
      });
      expect(out).toEqual({
        ...CLOSED,
        reported: name === 'raises' ? ['policy raised'] : [],
      });
    });

  for (const [name, answer, reason] of [
    ['closes', 'close', 'closed'],
    ['refuses the write', 'refuse', 'can-write'],
  ] as const)
    it(`the policy ${name} with a clear waiting for the start: the clear rejects '${reason}'`, async () => {
      let clear = { now: 'not asked' };
      const { out } = await run((w) => {
        clear = watched(w.seat.clearOutbox());
        w.on.canWrite = () => {
          if (answer === 'close') w.seat.close();
          return false;
        };
      });
      expect(clear.now).toBe(reason);
      expect(out).toEqual(
        answer === 'close'
          ? CLOSED
          : {
              ...ended(''),
              ejects: ['can-write'],
              reported: [],
              early: 'can-write',
              late: 'can-write',
            },
      );
    });
});
