import { createRelay, type RelaySocket } from './relay';
import {
  MESH_PROTO_VERSION,
  type Dot,
  type Hlc,
  type RegisterCheckpoint,
  type ServerMsg,
  type SyncOp,
} from './wire';

// What a room hands a joiner is bounded by its live content, not by its history. A value that a
// later write of another origin superseded is collected by the write that superseded it, whatever
// the length of the delta tail, and a value that entered with a cut is bounded by the cut itself.

const ROOM = 'r';
let rids = 0;

function client(
  relay: ReturnType<typeof createRelay>,
  origin: string,
  clock: { p: number },
) {
  const sent: ServerMsg[] = [];
  const sock: RelaySocket = { send: (m) => sent.push(m) };
  const conn = relay.connect(sock, { writer: origin });
  let version = 0;
  const instance = (): string => {
    for (let i = sent.length - 1; i >= 0; i--) {
      const m = sent[i];
      if (m.t === 'welcome') return m.instance;
    }
    throw new Error(`${origin} was never welcomed`);
  };
  return {
    sent,
    hello: () =>
      conn.receive({
        t: 'hello',
        room: ROOM,
        origin,
        proto: MESH_PROTO_VERSION,
        policyVersion: 0,
        rid: ++rids,
      }),
    /** Sends one envelope and answers its dot. */
    env: (ops: SyncOp[]): Dot => {
      const hlc = { p: ++clock.p, l: 0 };
      conn.receive({
        t: 'env',
        room: ROOM,
        env: {
          proto: MESH_PROTO_VERSION,
          instance: instance(),
          origin,
          writer: origin,
          version: ++version,
          hlc,
          policyVersion: 0,
          ops,
        },
      });
      return { origin, hlc };
    },
    leave: () => conn.disconnect(),
  };
}

const set = (path: string[], next: unknown, cites: Dot[] = []): SyncOp => ({
  kind: 'set',
  path,
  next,
  cites,
  epoch: 0,
});
const del = (path: string[], cites: Dot[]): SyncOp => ({
  kind: 'delete',
  path,
  prev: undefined,
  cites,
  epoch: 0,
});

const bytesOf = (value: unknown): number => JSON.stringify(value).length;

const LIVE = { name: 'app', text: 'x'.repeat(2_000) };
const BRANCH = { base: 'y'.repeat(20_000) };
const BRANCHES = 5;

function rig(options: Parameters<typeof createRelay>[0] = {}) {
  const relay = createRelay(options);
  const clock = { p: 0 };
  const person = client(relay, 'person', clock);
  person.hello();
  person.env([set([], { doc: LIVE, forks: {} })]);
  let joiners = 0;
  return {
    relay,
    person,
    /** Another origin writes a whole branch record; the person then deletes it, citing it. */
    /** A branch written and left open; answers the delete that finishes it later. */
    openBranch: (i: number): (() => void) => {
      const agent = client(relay, `agent-${i}`, clock);
      agent.hello();
      const written = agent.env([set(['forks', `f${i}`], BRANCH)]);
      agent.leave();
      return () => person.env([del(['forks', `f${i}`], [written])]);
    },
    finishedBranch: (i: number): void => {
      const agent = client(relay, `agent-${i}`, clock);
      agent.hello();
      const written = agent.env([set(['forks', `f${i}`], BRANCH)]);
      agent.leave();
      person.env([del(['forks', `f${i}`], [written])]);
    },
    /** The registers a fresh joiner is welcomed with, in bytes. */
    welcomeBytes: (): number => {
      const joiner = client(relay, `joiner-${++joiners}`, clock);
      joiner.hello();
      joiner.leave();
      const welcome = joiner.sent.find((m) => m.t === 'welcome');
      if (welcome?.t !== 'welcome' || welcome.mode !== 'snapshot')
        throw new Error('expected a snapshot welcome');
      return bytesOf(welcome.registers ?? welcome.seed);
    },
  };
}

const live = bytesOf(LIVE);
const branch = bytesOf(BRANCH);

describe('relay retention: a joiner is sent the live content, not the history', () => {
  it('the fixture is a small document beside large branches', () => {
    expect(branch).toBeGreaterThan(5 * live);
  });

  it('a young room holds no value of a deleted branch once the delete is admitted', () => {
    const room = rig();
    for (let i = 1; i <= BRANCHES; i++) room.finishedBranch(i);

    expect(room.relay.room(ROOM)?.seq).toBeLessThan(1000);
    expect(room.welcomeBytes()).toBeLessThan(live + branch / 2);
  });

  it('a room holds no value of a deleted branch in the envelopes after a cut', () => {
    const room = rig({ policy: { verifyCitations: true } });
    room.finishedBranch(0);
    expect(room.relay.cut(ROOM, { reason: 'compaction' })).toBe(true);

    for (let i = 1; i <= BRANCHES; i++) room.finishedBranch(i);

    expect(room.welcomeBytes()).toBeLessThan(live + branch / 2);
  });

  // the agent's origin never writes in the new generation, so nothing there settles it: the
  // bound for a seeded value has to come from the cut itself
  it('a branch open across a cut is gone once it is deleted after the cut', () => {
    const room = rig({ policy: { verifyCitations: true } });
    const finish = [1, 2, 3, 4, 5].map((i) => room.openBranch(i));
    expect(room.relay.cut(ROOM, { reason: 'compaction' })).toBe(true);

    for (const done of finish) done();

    expect(room.welcomeBytes()).toBeLessThan(live + branch / 2);
  });

  it('with a two-envelope tail that branch goes the same way: the trim does not decide it', () => {
    const room = rig({ policy: { verifyCitations: true }, journalLimit: 2 });
    const finish = [1, 2, 3, 4, 5].map((i) => room.openBranch(i));
    expect(room.relay.cut(ROOM, { reason: 'compaction' })).toBe(true);
    for (const done of finish) done();

    for (let i = 0; i < 20; i++)
      room.person.env([set(['doc', 'name'], `n${i}`)]);

    expect(room.welcomeBytes()).toBeLessThan(live + branch / 2);
  });

  it('a value another origin overwrote goes with the write that overwrote it', () => {
    const room = rig();
    const clock = { p: 1_000 };
    const other = client(room.relay, 'other', clock);
    other.hello();
    const big = other.env([set(['doc', 'draft'], BRANCH)]);
    other.leave();

    room.person.env([set(['doc', 'draft'], 'short', [big])]);

    expect(room.welcomeBytes()).toBeLessThan(live + branch / 2);
  });

  it('keeps a branch nobody deleted: the bound is on dead values only', () => {
    const room = rig();
    const clock = { p: 1_000 };
    const agent = client(room.relay, 'agent-open', clock);
    agent.hello();
    agent.env([set(['forks', 'open'], BRANCH)]);

    expect(room.welcomeBytes()).toBeGreaterThan(live + branch);
  });

  it('with a long tail and a short one the same history ends at the same size', () => {
    const sizes = [1000, 2, 0].map((journalLimit) => {
      const room = rig({ journalLimit });
      for (let i = 1; i <= BRANCHES; i++) room.finishedBranch(i);
      return room.welcomeBytes();
    });

    expect(new Set(sizes).size).toBe(1);
  });
});

// A checkpoint restored without its generation record brings registers and nothing that judged
// them. The restore is then the boundary: what enters sets, per origin, the stamp the room starts
// from (siblings and watermarks alike), and what a full pass can take is taken there.
describe('relay retention: a checkpoint restored without its generation record', () => {
  const at = (p: number): Hlc => ({ p, l: 0 });
  const entering: readonly RegisterCheckpoint[] = [
    {
      path: [],
      siblings: [
        {
          kind: 'set',
          value: { doc: LIVE, forks: {} },
          writer: 'person',
          origin: 'person',
          hlc: at(10),
          epoch: 0,
        },
      ],
      water: {},
    },
    {
      // a branch the person deleted, citing it: superseded, still held
      path: ['forks', 'f1'],
      siblings: [
        {
          kind: 'set',
          value: BRANCH,
          writer: 'agent-1',
          origin: 'agent-1',
          hlc: at(15),
          epoch: 0,
        },
        {
          kind: 'delete',
          writer: 'person',
          origin: 'person',
          hlc: at(18),
          epoch: 0,
        },
      ],
      water: { 'agent-1': at(15) },
    },
    {
      // a watermark whose value is gone: the only trace of agent-2
      path: ['forks', 'f2'],
      siblings: [
        {
          kind: 'delete',
          writer: 'person',
          origin: 'person',
          hlc: at(19),
          epoch: 0,
        },
      ],
      water: { 'agent-2': at(17) },
    },
  ];

  function restored() {
    const records: {
      readonly preCutMax: Readonly<Record<string, Hlc>>;
      readonly reason: string;
    }[] = [];
    const relay = createRelay({
      policy: { verifyCitations: true },
      onRow: (_room, row) => {
        if (row.kind === 'cut') records.push(row.record);
      },
    });
    expect(relay.hydrate(ROOM, { seq: 3, registers: entering })).toBe(true);
    const welcomeOf = (origin: string): string => {
      const joiner = client(relay, origin, { p: 100 });
      joiner.hello();
      joiner.leave();
      const welcome = joiner.sent.find((m) => m.t === 'welcome');
      if (welcome?.t !== 'welcome' || welcome.mode !== 'snapshot')
        throw new Error('expected a snapshot welcome');
      return JSON.stringify(welcome.registers ?? welcome.seed);
    };
    return { relay, records, welcomeOf };
  }

  it('the restore is its own generation, and its registers are served', () => {
    const room = restored();
    expect(room.welcomeOf('joiner-a')).toContain(LIVE.text);
    expect(room.records.map((r) => r.reason)).toEqual(['restore']);
  });

  it('the room starts from the highest stamp that entered, per origin, watermarks included', () => {
    const room = restored();
    room.welcomeOf('joiner-a');
    expect(room.records[0].preCutMax).toEqual({
      person: at(19),
      'agent-1': at(15),
      'agent-2': at(17),
    });
  });

  it('a joiner is not sent the superseded branch that entered', () => {
    const room = restored();
    expect(room.welcomeOf('joiner-a').length).toBeLessThan(branch);
  });

  it('a write stamped at or below what entered from its origin is refused', () => {
    const room = restored();
    const late = client(room.relay, 'agent-2', { p: 15 });
    late.hello();
    late.env([set(['note'], 'late')]);
    late.leave();
    expect(room.welcomeOf('joiner-a')).not.toContain('"late"');
  });

  it('a write stamped above what entered from its origin is admitted', () => {
    const room = restored();
    const next = client(room.relay, 'agent-2', { p: 17 });
    next.hello();
    next.env([set(['note'], 'next')]);
    next.leave();
    expect(room.welcomeOf('joiner-a')).toContain('"next"');
  });
});
