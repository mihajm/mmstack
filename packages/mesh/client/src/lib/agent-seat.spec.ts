import { TestBed } from '@angular/core/testing';
import {
  createRelay,
  pathPrefixAcl,
  type ClientMsg,
  type CutRow,
  type PrincipalCtx,
  type Relay,
  type RelayRow,
  type SeqEnvelope,
  type ServerMsg,
} from '@mmstack/mesh-protocol';
import {
  compareHlc,
  createStoreContext,
  OP_PROTO_VERSION,
  STORE_RESERVED_KEYS,
  store,
} from '@mmstack/primitives/core';
import { agentSeat, describeOp, setAtPath, type SeatEvent } from './agent-seat';
import { meshSync } from './mesh-sync';
import { directTransport, type MeshTransportFactory } from './transport';

type Doc = {
  title: string;
  nested: { a: number; b: number };
  tasks: Record<string, { title: string; done: boolean }>;
};
const initial = (): Doc => ({
  title: 'init',
  nested: { a: 0, b: 0 },
  tasks: {},
});

function seat(relay: Relay, writer: string, over?: object) {
  const events: SeatEvent[] = [];
  const s = agentSeat<Doc>(initial(), {
    room: 'case-1',
    writer,
    transport: directTransport(relay, { writer, kind: 'agent' }),
    ...over,
  });
  s.changes((e) => events.push(e));
  return { s, events };
}

/** Wraps a transport so inbound frames can be held back (stableSnapshot windows) and the
 *  live connection dropped (reconnect paths), while outbound sends flow untouched. */
function gatedTransport(relay: Relay, ctx: PrincipalCtx) {
  const inner = directTransport(relay, ctx);
  let paused = false;
  const queue: ServerMsg[] = [];
  let dispatch: ((m: ServerMsg) => void) | undefined;
  let dropCurrent: (() => void) | undefined;
  const factory: MeshTransportFactory = () => {
    const t = inner();
    const cbs = new Set<(m: ServerMsg) => void>();
    dispatch = (m) => {
      for (const cb of [...cbs]) cb(m);
    };
    dropCurrent = () => t.close();
    t.onMessage((m) => {
      if (paused) queue.push(m);
      else dispatch?.(m);
    });
    return {
      send: (m) => t.send(m),
      onMessage: (cb) => {
        cbs.add(cb);
        return () => cbs.delete(cb);
      },
      onClose: (cb) => t.onClose(cb),
      close: () => t.close(),
    };
  };
  return {
    factory,
    pause: () => {
      paused = true;
    },
    resume: () => {
      paused = false;
      for (const m of queue.splice(0)) dispatch?.(m);
    },
    drop: () => dropCurrent?.(),
  };
}

const changes = (events: SeatEvent[]) =>
  events.filter((e) => e.kind === 'change');

// a seat starts once its journal has loaded and sends a write once its record is stored; a
// meshSync emission rides the app tick
async function settle(): Promise<void> {
  const round = async () => {
    for (let i = 0; i < 20; i++) {
      await Promise.resolve();
      TestBed.tick();
    }
  };
  await round();
  if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
  else await new Promise<void>((r) => setTimeout(r, 0));
  await round();
}

// seats join one after another, so only the first seeds the empty room
async function seats(relay: Relay, ...writers: string[]) {
  const out: ReturnType<typeof seat>[] = [];
  for (const w of writers) {
    out.push(seat(relay, w));
    await settle();
  }
  return out;
}

describe('agentSeat (headless peer over an in-process relay)', () => {
  it('boots with no injection context, seeds a fresh room, and hydrates a late joiner', async () => {
    const relay = createRelay();
    const a = seat(relay, 'agent-a'); // no TestBed anywhere on this path
    await settle();
    expect(a.s.status()).toBe('live');

    a.s.write(() => a.s.doc.title.set('from-a'));
    await settle();

    const b = seat(relay, 'agent-b');
    await settle();
    expect(b.s.status()).toBe('live');
    expect(b.s.snapshot()).toEqual({
      title: 'from-a',
      nested: { a: 0, b: 0 },
      tasks: {},
    });
    a.s.close();
    b.s.close();
  });

  it('replicates live writes with attribution, in seq order, and never echoes own writes', async () => {
    const relay = createRelay();
    const [a, b] = await seats(relay, 'agent-a', 'agent-b');

    a.s.write(() => a.s.doc.nested.a.set(1));
    b.s.write(() => b.s.doc.nested.b.set(2));
    a.s.setAtPath('title', 'renamed');
    await settle();

    expect(a.s.snapshot()).toEqual(b.s.snapshot());
    expect(a.s.snapshot().nested).toEqual({ a: 1, b: 2 });
    expect(a.s.snapshot().title).toBe('renamed');

    // b saw exactly a's two batches, attributed, seq strictly increasing
    const bChanges = changes(b.events);
    expect(bChanges.map((c) => c.writer)).toEqual(['agent-a', 'agent-a']);
    for (let i = 1; i < bChanges.length; i++) {
      expect(bChanges[i].seq).toBeGreaterThan(bChanges[i - 1].seq);
    }
    // a saw only b's batch — its own writes never come back through changes
    expect(changes(a.events).map((c) => c.writer)).toEqual(['agent-b']);
    a.s.close();
    b.s.close();
  });

  it('N seats: three collaborators converge and each stream attributes the other two', async () => {
    const relay = createRelay();
    const all = await seats(relay, 'hints', 'review', 'human');
    const [hints, review, human] = all;

    hints.s.setAtPath('tasks.h1', { title: 'hint', done: false });
    review.s.setAtPath('tasks.r1', { title: 'review', done: false });
    human.s.setAtPath('title', 'planned');
    await settle();

    const docs = all.map(({ s }) => s.snapshot());
    expect(docs[0]).toEqual(docs[1]);
    expect(docs[1]).toEqual(docs[2]);
    expect(Object.keys(docs[0].tasks).sort()).toEqual(['h1', 'r1']);

    expect(new Set(changes(hints.events).map((c) => c.writer))).toEqual(
      new Set(['review', 'human']),
    );
    expect(new Set(changes(human.events).map((c) => c.writer))).toEqual(
      new Set(['hints', 'review']),
    );
    for (const { s } of all) s.close();
  });

  it('fork(): a committed proposal survives a concurrent room edit as a real concurrent write', async () => {
    const relay = createRelay();
    const [a, b] = await seats(relay, 'human', 'agent');

    const proposal = b.s.fork();
    setAtPath(proposal.store, 'tasks.fix1', { title: 'proposed', done: false });
    setAtPath(proposal.store, 'title', 'from-fork');

    // a room edit lands while the proposal is open
    a.s.write(() => a.s.doc.nested.a.set(7));
    await settle();
    expect(b.s.snapshot().nested.a).toBe(7); // seat replica moved under the open fork

    proposal.commit();
    await settle();

    // the commit cites only what the fork observed at creation, so it lands as a
    // concurrent write; the room edit survives, the proposal lands, replicas agree
    expect(a.s.snapshot()).toEqual(b.s.snapshot());
    expect(a.s.snapshot().nested.a).toBe(7);
    expect(a.s.snapshot().tasks['fix1']).toEqual({
      title: 'proposed',
      done: false,
    });
    expect(a.s.snapshot().title).toBe('from-fork');
    a.s.close();
    b.s.close();
  });

  it('fork(): discard() drops staged edits without emitting anything', async () => {
    const relay = createRelay();
    const [a, b] = await seats(relay, 'human', 'agent');
    const before = changes(a.events).length;

    const proposal = b.s.fork();
    setAtPath(proposal.store, 'title', 'never-lands');
    proposal.discard();
    await settle();

    expect(a.s.snapshot().title).toBe('init');
    expect(changes(a.events).length).toBe(before);
    a.s.close();
    b.s.close();
  });

  it('ejects a seat that writes outside its policy scope; the room never sees the write', async () => {
    const policy = pathPrefixAcl([
      { prefix: ['tasks'], allow: (ctx) => ctx.writer === 'scoped-agent' },
      { prefix: [], allow: (ctx) => ctx.writer !== 'scoped-agent' },
    ]);
    const relay = createRelay({ policy });
    const human = seat(relay, 'human');
    await settle();
    let ejectedFor: string | undefined;
    const rogue = seat(relay, 'scoped-agent', {
      onEject: (reason: string) => (ejectedFor = reason),
    });
    await settle();
    expect(rogue.s.status()).toBe('live');

    rogue.s.setAtPath('title', 'out-of-scope');
    await settle();

    expect(rogue.s.status()).toBe('ejected');
    expect(ejectedFor).toBe('can-write');
    expect(human.s.snapshot().title).toBe('init');
    // the refused write is still folded into the ejected replica — never a cacheable base
    expect(rogue.s.stableSnapshot()).toBeNull();
    human.s.close();
    rogue.s.close();
  });

  it('a fresh-room seed that trips the emit-side policy ejects the seat — the welcome must not revive it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const policy = pathPrefixAcl([
        { prefix: ['tasks'], allow: (ctx) => ctx.writer === 'scoped-agent' },
        { prefix: [], allow: (ctx) => ctx.writer !== 'scoped-agent' },
      ]);
      let ejectedFor: string | undefined;
      // first member of a fresh room: the seat itself seeds, and the seed writes outside
      // its scope — the eject fires INSIDE welcome handling and must stick
      const rogue = seat(createRelay(), 'scoped-agent', {
        policy,
        onEject: (reason: string) => (ejectedFor = reason),
      });
      await settle();

      expect(rogue.s.status()).toBe('ejected');
      expect(ejectedFor).toBe('can-write');
      expect(rogue.s.stableSnapshot()).toBeNull();
      rogue.s.close();
    } finally {
      warn.mockRestore();
    }
  });
});

describe('agentSeat stableSnapshot + changes (cache alignment)', () => {
  it('is null while a local write is unacknowledged, and seq-stamped once the room sequenced it', async () => {
    const relay = createRelay();
    const gate = gatedTransport(relay, { writer: 'agent-a', kind: 'agent' });
    const a = agentSeat<Doc>(initial(), {
      room: 'case-1',
      writer: 'agent-a',
      transport: gate.factory,
    });
    await settle();
    expect(a.status()).toBe('live');

    const settled = a.stableSnapshot();
    expect(settled).not.toBeNull();

    gate.pause(); // the relay's echo (our ack) is now held back
    a.write(() => a.doc.title.set('in-flight'));
    await settle();
    expect(a.stableSnapshot()).toBeNull();

    gate.resume();
    await settle();
    const after = a.stableSnapshot();
    expect(after).not.toBeNull();
    expect(after!.doc.title).toBe('in-flight');
    expect(after!.seq).toBeGreaterThan(settled!.seq);
    a.close();
  });

  it('counts a same-tick unflushed write as pending, not as part of a stable base', async () => {
    const relay = createRelay();
    const gate = gatedTransport(relay, { writer: 'agent-a', kind: 'agent' });
    const a = agentSeat<Doc>(initial(), {
      room: 'case-1',
      writer: 'agent-a',
      transport: gate.factory,
    });
    await settle(); // started and live: before the start it is null whatever is written
    gate.pause();
    a.doc.title.set('raw-write'); // no write() wrapper, emission still microtask-pending
    expect(a.stableSnapshot()).toBeNull(); // stableSnapshot flushes first — never a stale stamp
    gate.resume();
    a.close();
  });

  it('an emit-side policy reject ejects the seat exactly as the relay would — one hop early, same outcome', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const policy = pathPrefixAcl([
        { prefix: ['tasks'], allow: (ctx) => ctx.writer === 'scoped-agent' },
        { prefix: [], allow: (ctx) => ctx.writer !== 'scoped-agent' },
      ]);
      const relay = createRelay({ policy });
      const human = seat(relay, 'human');
      await settle();

      // same rogue write twice: caught locally (seat carries the policy) vs caught at the
      // relay (seat carries none). The emit-side check is an optimization, never the
      // enforcement — so the two paths must be observationally identical.
      const outcomes: object[] = [];
      for (const local of [policy, undefined]) {
        let ejectedFor: string | undefined;
        const rogue = seat(relay, 'scoped-agent', {
          policy: local,
          onEject: (reason: string) => (ejectedFor = reason),
        });
        await settle();
        rogue.s.setAtPath('title', 'out-of-scope');
        await settle();
        const outcome = {
          status: rogue.s.status(),
          reason: ejectedFor,
          stable: rogue.s.stableSnapshot(),
          kept: rogue.s.snapshot().title, // the refused value stays visible for post-mortem
        };
        rogue.s.close();
        outcomes.push(outcome);
      }

      expect(outcomes[0]).toEqual(outcomes[1]);
      expect(outcomes[0]).toEqual({
        status: 'ejected',
        reason: 'can-write',
        stable: null,
        kept: 'out-of-scope',
      });
      expect(human.s.snapshot().title).toBe('init'); // the room saw neither attempt
      expect(warn).toHaveBeenCalled();
      human.s.close();
    } finally {
      warn.mockRestore();
    }
  });

  it('two replicas at the same seq produce identical stable snapshots (the cacheable claim)', async () => {
    const relay = createRelay();
    const [a, b] = await seats(relay, 'agent-a', 'agent-b');

    a.s.write(() => a.s.doc.nested.a.set(5));
    b.s.write(() => b.s.doc.title.set('both'));
    await settle();

    const sa = a.s.stableSnapshot();
    const sb = b.s.stableSnapshot();
    expect(sa).not.toBeNull();
    expect(sa!.seq).toBe(sb!.seq);
    expect(JSON.stringify(sa!.doc)).toBe(JSON.stringify(sb!.doc));
    a.s.close();
    b.s.close();
  });

  it('a reconnect covered by the journal resumes via delta: contiguous change events, no resync', async () => {
    vi.useFakeTimers();
    try {
      const relay = createRelay();
      const gate = gatedTransport(relay, { writer: 'agent-b', kind: 'agent' });
      const a = seat(relay, 'agent-a');
      await settle();
      const events: SeatEvent[] = [];
      const b = agentSeat<Doc>(initial(), {
        room: 'case-1',
        writer: 'agent-b',
        transport: gate.factory,
      });
      b.changes((e) => events.push(e));
      await settle();
      const seqBefore = changes([...events]).at(-1)?.seq ?? 0;
      // the join's own snapshot arrives after the subscription now (the seat starts a moment later)
      expect(events.map((e) => e.kind)).toEqual(['resync']);
      events.length = 0;

      gate.drop();
      expect(b.status()).toBe('reconnecting');
      a.s.write(() => a.s.doc.nested.a.set(1));
      await settle();
      a.s.write(() => a.s.doc.nested.b.set(2));
      await settle();

      await vi.advanceTimersByTimeAsync(700); // past base backoff + jitter
      await settle();
      expect(b.status()).toBe('live');
      expect(b.snapshot().nested).toEqual({ a: 1, b: 2 });

      expect(events.some((e) => e.kind === 'resync')).toBe(false);
      const seqs = changes(events)
        .map((c) => c.seq)
        .filter((s) => s > seqBefore);
      expect(seqs.length).toBe(2); // the two missed writes arrived as individual batches
      for (let i = 1; i < seqs.length; i++)
        expect(seqs[i]).toBeGreaterThan(seqs[i - 1]);
      a.s.close();
      b.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a reconnect past the journal resyncs: one resync event, converged doc, re-checkpointable seq', async () => {
    vi.useFakeTimers();
    try {
      const relay = createRelay({ journalLimit: 2 });
      const gate = gatedTransport(relay, { writer: 'agent-b', kind: 'agent' });
      const a = seat(relay, 'agent-a');
      await settle();
      const events: SeatEvent[] = [];
      const b = agentSeat<Doc>(initial(), {
        room: 'case-1',
        writer: 'agent-b',
        transport: gate.factory,
      });
      b.changes((e) => events.push(e));
      await settle();

      gate.drop();
      events.length = 0;
      for (let i = 1; i <= 5; i++) {
        a.s.write(() => a.s.doc.nested.a.set(i)); // compacts the journal past b's seq
        await settle();
      }

      await vi.advanceTimersByTimeAsync(700);
      await settle();
      expect(b.status()).toBe('live');

      // the gap is not replayable — the seat must say so instead of silently resuming
      expect(events.map((e) => e.kind)).toEqual(['resync']);
      expect(b.snapshot().nested.a).toBe(5);
      const stable = b.stableSnapshot();
      expect(stable).not.toBeNull();
      expect(stable!.seq).toBe((events[0] as { seq: number }).seq);
      expect(JSON.stringify(stable!.doc)).toBe(JSON.stringify(a.s.snapshot()));
      a.s.close();
      b.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a late joiner past compaction gets a resync as its first event, stamped at the snapshot seq', async () => {
    const relay = createRelay({ journalLimit: 2 });
    const a = seat(relay, 'agent-a');
    await settle();
    for (let i = 1; i <= 5; i++) {
      a.s.write(() => a.s.doc.nested.a.set(i));
      await settle();
    }

    // hold the welcome back so the subscription observes it (a real network is async anyway)
    const gate = gatedTransport(relay, { writer: 'agent-b', kind: 'agent' });
    gate.pause();
    const events: SeatEvent[] = [];
    const b = agentSeat<Doc>(initial(), {
      room: 'case-1',
      writer: 'agent-b',
      transport: gate.factory,
    });
    b.changes((e) => events.push(e));
    await settle();
    gate.resume();
    await settle();

    expect(b.status()).toBe('live');
    expect(events[0]?.kind).toBe('resync');
    expect(b.snapshot()).toEqual(a.s.snapshot());
    expect(b.stableSnapshot()?.seq).toBe((events[0] as { seq: number }).seq);
    a.s.close();
    b.close();
  });
});

describe('agentSeat schema honesty (scripted relay)', () => {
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
    const rid = (): number | undefined => {
      const hello = sent.findLast((m) => m.t === 'hello');
      return hello?.t === 'hello' ? hello.rid : undefined;
    };
    return { sent, factory, rid, push: (m: ServerMsg) => deliver?.(m) };
  }

  // the generation fields every welcome carries now
  const gen = { lineage: 'L', index: 0, replayBase: 0, empty: false };

  // a snapshot of the room at `seq` whose title peer-b set to `title`
  const snapshotWelcome = (
    seq: number,
    rid: number | undefined,
    title: string,
    schemaVersion: number,
    instance = 'i1',
  ): ServerMsg =>
    ({
      t: 'welcome',
      room: 'case-1',
      rid,
      seq,
      instance,
      ...gen,
      schemaVersion,
      peers: [],
      members: [],
      mode: 'snapshot',
      registers: [
        {
          path: [],
          siblings: [
            {
              kind: 'set',
              value: { ...initial(), title },
              writer: 'agent-b',
              origin: 'peer-b',
              hlc: { p: seq, l: 0 },
              epoch: 0,
            },
          ],
          water: {},
        },
      ],
      wm: { 'peer-b': 1 },
      reason: 'genesis',
      policy: 'replay',
      extent: {},
      preCutMax: {},
      firstStamps: {},
      receipts: {},
      ranges: {},
      settled: {},
    }) as ServerMsg;

  it('a newer-schema envelope inside a delta welcome ejects and never revives to live', async () => {
    const wire = scripted();
    let ejectedFor: string | undefined;
    const a = agentSeat<Doc>(initial(), {
      room: 'case-1',
      writer: 'agent-a',
      transport: wire.factory,
      schemaVersion: 1,
      onEject: (reason) => (ejectedFor = reason),
    });
    expect(a.status()).toBe('connecting');
    await settle();

    const migration: SeqEnvelope = {
      proto: OP_PROTO_VERSION,
      instance: '',
      origin: 'migrator',
      writer: 'deploy-job',
      version: 1,
      hlc: { p: 1, l: 0 },
      policyVersion: 0,
      schemaVersion: 2,
      ops: [{ kind: 'set', path: ['title'], next: 'v2', cites: [], epoch: 0 }],
      seq: 3,
    };
    wire.push({
      t: 'welcome',
      room: 'case-1',
      rid: wire.rid(),
      seq: 3,
      instance: 'i1',
      ...gen,
      schemaVersion: 2,
      peers: [],
      members: [],
      mode: 'delta',
      envs: [migration],
    });
    await settle();

    // the eject wins over the rest of the welcome — status must not flip back to live
    expect(a.status()).toBe('ejected');
    expect(ejectedFor).toBe('schema');
    expect(a.stableSnapshot()).toBeNull();
    a.close();
  });

  it('a newer-schema envelope on a LIVE, settled seat ejects without stamping its seq on the old document', async () => {
    const wire = scripted();
    let ejectedFor: string | undefined;
    const a = agentSeat<Doc>(initial(), {
      room: 'case-1',
      writer: 'agent-a',
      transport: wire.factory,
      schemaVersion: 1,
      onEject: (reason) => (ejectedFor = reason),
    });
    await settle();
    // a fresh seat asks for a snapshot: the room at seq 2, where peer-b set the title to v1
    wire.push(snapshotWelcome(2, wire.rid(), 'v1', 1));
    await settle();
    expect(a.status()).toBe('live');
    const before = a.stableSnapshot();
    expect(before).toEqual({ seq: 2, doc: { ...initial(), title: 'v1' } });

    // the migration lands as a live envelope: rejected by schema, never applied
    wire.push({
      t: 'env',
      room: 'case-1',
      env: {
        proto: OP_PROTO_VERSION,
        instance: '',
        origin: 'migrator',
        writer: 'deploy-job',
        version: 1,
        hlc: { p: 2, l: 0 },
        policyVersion: 0,
        schemaVersion: 2,
        ops: [
          { kind: 'set', path: ['title'], next: 'v2', cites: [], epoch: 0 },
        ],
        seq: 3,
      },
    });
    await settle();
    expect(a.status()).toBe('ejected');
    expect(ejectedFor).toBe('schema');
    // a snapshot never carries a seq the seat did not fold: still seq 2, still the v1 doc
    const after = a.stableSnapshot();
    expect(after === null || after.seq === 2).toBe(true);
    expect(after?.doc.title ?? 'v1').toBe('v1');
    expect(after?.seq).not.toBe(3);
    a.close();
  });

  async function liveSettledSeat(
    wire: ReturnType<typeof scripted>,
    instance = 'i1',
  ) {
    let ejectedFor: string | undefined;
    const a = agentSeat<Doc>(initial(), {
      room: 'case-1',
      writer: 'agent-a',
      transport: wire.factory,
      schemaVersion: 1,
      onEject: (reason) => (ejectedFor = reason),
    });
    await settle();
    wire.push(snapshotWelcome(2, wire.rid(), 'v1', 1, instance));
    await settle();
    expect(a.status()).toBe('live');
    expect(a.stableSnapshot()).toEqual({
      seq: 2,
      doc: { ...initial(), title: 'v1' },
    });
    return { a, ejected: () => ejectedFor };
  }

  function remoteEnv(
    origin: string,
    writer: string,
    version: number,
    seq: number,
    title: string,
    schemaVersion: number,
  ): SeqEnvelope {
    return {
      proto: OP_PROTO_VERSION,
      instance: 'i1',
      origin,
      writer,
      version,
      hlc: { p: seq, l: 0 },
      policyVersion: 0,
      schemaVersion,
      ops: [{ kind: 'set', path: ['title'], next: title, cites: [], epoch: 0 }],
      seq,
    };
  }

  it('a delta welcome that ejects mid-list applies nothing after the eject', async () => {
    const wire = scripted();
    const { a, ejected } = await liveSettledSeat(wire);
    wire.push({
      t: 'welcome',
      room: 'case-1',
      seq: 4,
      instance: 'i1',
      ...gen,
      schemaVersion: 2,
      peers: [],
      members: [],
      mode: 'delta',
      envs: [
        remoteEnv('migrator', 'deploy-job', 1, 3, 'v2', 2),
        remoteEnv('peer-b', 'agent-b', 2, 4, 'after', 1),
      ],
    });
    await settle();
    expect(a.status()).toBe('ejected');
    expect(ejected()).toBe('schema');
    expect(a.snapshot().title).toBe('v1'); // seq 4 never landed
    const after = a.stableSnapshot();
    expect(after === null || after.seq === 2).toBe(true);
    a.close();
  });

  it('an instance change whose first delta envelope ejects keeps the old seq, not zero', async () => {
    const wire = scripted();
    const { a } = await liveSettledSeat(wire);
    wire.push({
      t: 'welcome',
      room: 'case-1',
      seq: 1,
      instance: 'i2',
      ...gen,
      index: 1,
      schemaVersion: 2,
      peers: [],
      members: [],
      mode: 'delta',
      envs: [remoteEnv('migrator', 'deploy-job', 1, 1, 'v2', 2)],
    });
    await settle();
    expect(a.status()).toBe('ejected');
    const after = a.stableSnapshot();
    expect(after === null || after.seq === 2).toBe(true);
    expect(after?.seq).not.toBe(0);
    a.close();
  });

  it('a local write after the eject latches divergence: no stable snapshot over changed content', async () => {
    const wire = scripted();
    const { a } = await liveSettledSeat(wire);
    wire.push({
      t: 'env',
      room: 'case-1',
      env: remoteEnv('migrator', 'deploy-job', 1, 3, 'v2', 2),
    });
    await settle();
    expect(a.status()).toBe('ejected');
    a.setAtPath('title', 'orphaned');
    await settle();
    expect(a.snapshot().title).toBe('orphaned'); // kept locally for post-mortem
    expect(a.stableSnapshot()).toBeNull(); // never labelled with seq 2
    a.close();
  });

  it('close() ends the stable-snapshot claim: an unwatched write after close is never labelled', async () => {
    const wire = scripted();
    const { a } = await liveSettledSeat(wire);
    expect(a.stableSnapshot()?.seq).toBe(2);
    a.close();
    a.setAtPath('title', 'after-close');
    await settle();
    expect(a.snapshot().title).toBe('after-close');
    expect(a.stableSnapshot()).toBeNull();
  });

  it('a malformed remote envelope never enters the change stream; the next valid batch still lands', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const wire = scripted();
      const events: SeatEvent[] = [];
      const a = agentSeat<Doc>(initial(), {
        room: 'case-1',
        writer: 'agent-a',
        transport: wire.factory,
      });
      a.changes((e) => events.push(e));
      await settle();
      wire.push(snapshotWelcome(0, wire.rid(), 'init', 0));
      await settle();
      expect(a.status()).toBe('live');

      const CTRL = String.fromCharCode(0x1f); // control chars fail wire validation
      const env = (over: object): ServerMsg => ({
        t: 'env',
        room: 'case-1',
        env: {
          proto: OP_PROTO_VERSION,
          instance: 'i1',
          writer: 'w2',
          version: 1,
          hlc: { p: 1, l: 0 },
          policyVersion: 0,
          ...over,
        } as SeqEnvelope,
      });
      wire.push(
        env({
          origin: `x${CTRL}y`,
          writer: 'forger',
          seq: 1,
          ops: [
            { kind: 'set', path: ['title'], next: 'HACK', cites: [], epoch: 0 },
          ],
        }),
      );
      wire.push(
        env({
          origin: 'peer-ok',
          writer: 'honest',
          seq: 2,
          ops: [
            {
              kind: 'set',
              path: ['title'],
              next: 'legit',
              cites: [],
              epoch: 0,
            },
          ],
        }),
      );
      await settle();

      expect(a.snapshot().title).toBe('legit'); // the malformed write never applied
      const got = changes(events);
      expect(got).toHaveLength(1); // and was never narrated — only the valid batch
      expect(got[0].writer).toBe('honest');
      a.close();
    } finally {
      warn.mockRestore();
    }
  });

  it('a sequenced envelope of another op protocol is never narrated; the stable snapshot at its seq is the document without it', async () => {
    const wire = scripted();
    const events: SeatEvent[] = [];
    const a = agentSeat<Doc>(initial(), {
      room: 'case-1',
      writer: 'agent-a',
      transport: wire.factory,
    });
    a.changes((e) => events.push(e));
    await settle();
    wire.push(snapshotWelcome(0, wire.rid(), 'init', 0));
    await settle();
    expect(a.status()).toBe('live');

    const env = (over: object): ServerMsg => ({
      t: 'env',
      room: 'case-1',
      env: {
        proto: OP_PROTO_VERSION,
        instance: 'i1',
        version: 1,
        hlc: { p: 1, l: 0 },
        policyVersion: 0,
        ...over,
      } as SeqEnvelope,
    });
    const title = (next: string) => [
      { kind: 'set', path: ['title'], next, cites: [], epoch: 0 },
    ];
    wire.push(
      env({
        proto: OP_PROTO_VERSION + 1,
        origin: 'peer-odd',
        writer: 'odd',
        seq: 1,
        ops: title('NOPE'),
      }),
    );
    await settle();

    expect(a.snapshot().title).toBe('init');
    expect(changes(events)).toHaveLength(0);
    // every seat of this op protocol drops it, so the document at this seq is one document
    expect(a.stableSnapshot()).toEqual({ seq: 1, doc: a.snapshot() });

    wire.push(
      env({ origin: 'peer-ok', writer: 'honest', seq: 2, ops: title('legit') }),
    );
    await settle();
    const got = changes(events);
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ seq: 2, writer: 'honest' });
    expect(a.stableSnapshot()).toEqual({ seq: 2, doc: a.snapshot() });
    expect(a.snapshot().title).toBe('legit');
    a.close();
  });
});

describe('agentSeat interop with meshSync (one wire contract, two shells)', () => {
  it('converges both directions with an Angular meshSync peer, with attribution', async () => {
    const relay = createRelay();
    const human = TestBed.runInInjectionContext(() => {
      const s = store<Doc>(initial());
      const mesh = meshSync(s, {
        room: 'case-1',
        writer: 'human',
        transport: directTransport(relay, { writer: 'human' }),
      });
      return { s, mesh };
    });
    await settle();
    expect(human.mesh.status()).toBe('live');

    const agent = seat(relay, 'agent-a');
    await settle();
    expect(agent.s.snapshot()).toEqual(human.s());

    human.s.title.set('from-human');
    TestBed.tick(); // meshSync emission rides the app tick
    await settle();

    expect(agent.s.snapshot().title).toBe('from-human');
    expect(changes(agent.events).at(-1)?.writer).toBe('human');

    agent.s.setAtPath('nested.a', 42);
    await settle();
    expect(human.s().nested.a).toBe(42);

    // the agent proposes on a fork; the human's replica gets it only on commit
    const proposal = agent.s.fork();
    setAtPath(proposal.store, 'tasks.t1', { title: 'draft', done: false });
    await settle();
    expect(human.s().tasks).toEqual({});
    proposal.commit();
    await settle();
    expect(human.s().tasks['t1']).toEqual({ title: 'draft', done: false });

    expect(human.mesh.peers().some((p) => p.writer === 'agent-a')).toBe(false); // presence is opt-in
    agent.s.setPresence({ name: 'Claude', kind: 'agent' });
    await settle();
    expect(
      human.mesh.peers().find((p) => p.writer === 'agent-a')?.data,
    ).toEqual({ name: 'Claude', kind: 'agent' });

    agent.s.close();
    human.mesh.close();
  });
});

describe('setAtPath', () => {
  const make = () =>
    store<Doc & { list: { v: number }[]; rec: Record<string, string> }>(
      {
        ...initial(),
        list: [{ v: 1 }, { v: 2 }],
        rec: { '0': 'zero' },
      },
      createStoreContext(), // injector-free, like the seat itself
    );

  it('writes through existing child signals, preserving untouched sibling identity', () => {
    const s = make();
    const before = s();
    setAtPath(s, 'nested.a', 9);
    const after = s();
    expect(after.nested.a).toBe(9);
    expect(after.nested.b).toBe(0);
    expect(after.tasks).toBe(before.tasks); // untouched subtree keeps its identity
    expect(after.list).toBe(before.list);
  });

  it('creates missing record keys and intermediate containers', () => {
    const s = make();
    setAtPath(s, 'tasks.t9.title', 'fresh');
    expect(s().tasks['t9']).toEqual({ title: 'fresh' });
    setAtPath(s, ['tasks', 't9', 'done'], true);
    expect(s().tasks['t9']).toEqual({ title: 'fresh', done: true });
  });

  it('addresses array elements by dot-string index without corrupting the array', () => {
    const s = make();
    const before = s();
    setAtPath(s, 'list.1.v', 22);
    const after = s();
    expect(Array.isArray(after.list)).toBe(true);
    expect(after.list.map((e) => e.v)).toEqual([1, 22]);
    expect(after.list[0]).toBe(before.list[0]); // untouched element identity preserved
  });

  it('treats a numeric-looking segment as a record key when the container is a record', () => {
    const s = make();
    setAtPath(s, 'rec.0', 'still-a-key');
    expect(s().rec).toEqual({ '0': 'still-a-key' });
  });

  it('writes under a data key named like a store method', () => {
    const s = make();
    setAtPath(s, 'tasks.update', { title: 'first', done: false });
    setAtPath(s, 'tasks.update.done', true);
    setAtPath(s, ['tasks', 'set', 'title'], 'second');
    expect(s().tasks).toEqual({
      update: { title: 'first', done: true },
      set: { title: 'second' },
    });
  });

  it('writes under every key the store node answers itself', () => {
    expect([...STORE_RESERVED_KEYS].sort()).toEqual(
      [
        'asReadonly',
        'asReadonlyStore',
        'inline',
        'mutate',
        'set',
        'update',
      ].sort(),
    );
    for (const key of [...STORE_RESERVED_KEYS, 'extend']) {
      const s = make();
      setAtPath(s, ['tasks', key], { note: 'a' });
      setAtPath(s, ['tasks', key, 'note'], 'b');
      setAtPath(s, ['tasks', key, 'deep', 'leaf'], 1);
      expect((s().tasks as Record<string, unknown>)[key]).toEqual({
        note: 'b',
        deep: { leaf: 1 },
      });
    }
  });

  it('accepts segment arrays and whole-node paths', () => {
    const s = make();
    setAtPath(s, ['title'], 'via-segments');
    expect(s().title).toBe('via-segments');
    setAtPath(s, 'nested', { a: 1, b: 1 });
    expect(s().nested).toEqual({ a: 1, b: 1 });
  });
});

describe('describeOp', () => {
  it('narrates set/delete/clear with dot paths and the writer', () => {
    expect(
      describeOp(
        { kind: 'set', path: ['plan', 'endDate'], next: '2026-10-11' },
        'mira',
      ),
    ).toBe('mira set plan.endDate to "2026-10-11"');
    expect(
      describeOp({ kind: 'delete', path: ['tasks', 't1'], prev: {} }, 'jo'),
    ).toBe('jo removed tasks.t1');
    expect(describeOp({ kind: 'clear', path: ['tasks'] }, 'jo')).toBe(
      'jo cleared tasks',
    );
  });

  it('labels the document root and truncates long values', () => {
    expect(describeOp({ kind: 'set', path: [], next: 1 }, 'w')).toBe(
      'w set the document root to 1',
    );
    const long = describeOp(
      { kind: 'set', path: ['t'], next: 'x'.repeat(500) },
      'w',
    );
    expect(long.length).toBeLessThan(160);
    expect(long.endsWith('…')).toBe(true);
  });
});

describe('seat.sync — the authority surface', () => {
  it('override emits an epoch-bumped op, from a seat and from a browser ref alike', async () => {
    const envs: SeqEnvelope[] = [];
    const relay = createRelay({
      onCommit: (_room, env) => {
        envs.push(env);
      },
    });
    const { s } = seat(relay, 'agent');
    await settle();
    s.sync.override(() => setAtPath(s.doc, 'title', 'authoritative'));
    await settle();
    const seatOp = envs.at(-1)!.ops[0];
    expect(seatOp.path).toEqual(['title']);
    expect(seatOp.epoch).toBe(1);

    const human = TestBed.runInInjectionContext(() => {
      const src = store<Doc>(initial());
      const mesh = meshSync(src, {
        room: 'case-1',
        writer: 'human',
        transport: directTransport(relay, { writer: 'human' }),
      });
      return { src, mesh };
    });
    await settle();
    expect(human.mesh.status()).toBe('live');
    human.mesh.sync.override(() => setAtPath(human.src, 'title', 'louder'));
    await settle();
    const refOp = envs.at(-1)!.ops[0];
    expect(refOp.epoch).toBe(2);
    human.mesh.close();
    s.close();
  });

  it('commitScope cites what the captured frontier observed, not what landed since', async () => {
    const envs: SeqEnvelope[] = [];
    const relay = createRelay({
      onCommit: (_room, env) => {
        envs.push(env);
      },
    });
    const [{ s: a }, { s: b }] = await seats(relay, 'a', 'b');
    const frontier = a.sync.captureFrontier();
    b.setAtPath('title', 'from-b');
    await settle();
    a.setAtPath('nested.a', 1);
    await settle();
    a.sync.commitScope(frontier, () => setAtPath(a.doc, 'title', 'from-a'));
    a.write(() => undefined);
    await settle();
    const scoped = envs.at(-1)!.ops.find((op) => op.path[0] === 'title')!;
    expect(scoped.cites).toEqual([]);
    a.setAtPath('title', 'plain');
    await settle();
    const plain = envs.at(-1)!.ops.find((op) => op.path[0] === 'title')!;
    expect(plain.cites.length).toBeGreaterThan(0);
    a.close();
    b.close();
  });

  it('a commitScope opened inside another hands the outer scope its frontier back', async () => {
    const envs: SeqEnvelope[] = [];
    const relay = createRelay({
      onCommit: (_room, env) => {
        envs.push(env);
      },
    });
    const [{ s: a }, { s: b }] = await seats(relay, 'a', 'b');
    const frontier = a.sync.captureFrontier();
    b.setAtPath('title', 'from-b');
    await settle();
    a.sync.commitScope(frontier, () => {
      a.sync.commitScope(a.sync.captureFrontier(), () =>
        setAtPath(a.doc, 'nested.a', 1),
      );
      setAtPath(a.doc, 'title', 'from-a');
    });
    a.write(() => undefined);
    await settle();
    const after = envs.at(-1)!.ops.find((op) => op.path[0] === 'title')!;
    expect(after.cites).toEqual([]);
    a.close();
    b.close();
  });

  it('liveUnder reads the live registers of a subtree, own and remote alike, from a seat and from a browser ref', async () => {
    const relay = createRelay();
    const [{ s: a }, { s: b }] = await seats(relay, 'a', 'b');
    a.setAtPath('nested.a', 1);
    await settle();
    b.setAtPath('title', 'from-b');
    await settle();
    const nested = a.sync.liveUnder(['nested']);
    expect(nested.map((r) => r.path)).toEqual([['nested', 'a']]);
    expect(nested[0].siblings.map((s) => s.writer)).toEqual(['a']);
    expect(
      a.sync.liveUnder(['title'])[0].siblings.map((s) => s.writer),
    ).toEqual(['b']);
    expect(
      b.sync.liveUnder(['nested'])[0].siblings.map((s) => s.writer),
    ).toEqual(['a']);

    const human = TestBed.runInInjectionContext(() => {
      const src = store<Doc>(initial());
      const mesh = meshSync(src, {
        room: 'case-1',
        writer: 'human',
        transport: directTransport(relay, { writer: 'human' }),
      });
      return { src, mesh };
    });
    await settle();
    expect(human.mesh.status()).toBe('live');
    expect(
      human.mesh.sync.liveUnder(['title'])[0].siblings.map((s) => s.writer),
    ).toEqual(['b']);

    // liveAt + appliedFrontier: every live sibling a replica holds is covered by its own vector
    expect(a.sync.liveAt(['title']).map((s) => s.writer)).toEqual(['b']);
    for (const peer of [a.sync, b.sync, human.mesh.sync]) {
      const frontier = peer.appliedFrontier();
      const rows = peer.liveUnder([]);
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) {
        for (const s of row.siblings) {
          expect(frontier[s.origin]).toBeDefined();
          expect(compareHlc(s.hlc, frontier[s.origin])).toBeLessThanOrEqual(0);
        }
      }
    }
    human.mesh.close();
    a.close();
    b.close();
  });
});

describe('agentSeat — the acknowledgement barrier', () => {
  it('waits for the room to confirm a write, and rejects when the seat ends with one outstanding', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const relay = createRelay({ onCommit: () => gate });
    const { s } = seat(relay, 'agent');
    await settle();

    s.setAtPath('title', 'pending');
    await settle();
    expect(s.acked()).toBe(false);

    let landed = false;
    const barrier = s.whenAcked().then(() => {
      landed = true;
    });
    await settle();
    expect(landed).toBe(false);

    release();
    await barrier;
    expect(landed).toBe(true);
    expect(s.acked()).toBe(true);

    s.close();
  });

  it('resolves at once when nothing is outstanding', async () => {
    const relay = createRelay();
    const { s } = seat(relay, 'agent');
    await settle();
    s.setAtPath('title', 'landed');
    await settle();

    expect(s.acked()).toBe(true);
    await expect(s.whenAcked()).resolves.toBeUndefined();
    s.close();
  });

  it('rejects, and stays unacked, when the seat is closed with a write outstanding', async () => {
    const relay = createRelay({
      onCommit: () => new Promise<void>(() => undefined),
    });
    const { s } = seat(relay, 'agent');
    await settle();
    s.setAtPath('title', 'outstanding');
    await settle();

    const barrier = s.whenAcked();
    s.close();
    await expect(barrier).rejects.toThrow('closed');
    expect(s.acked()).toBe(false);
  });
});

describe('agentSeat — seeding a fresh room under a root-write policy', () => {
  // the room's write policy: an agent may establish an empty room and never rewrite the root
  const seatPolicy = {
    canWrite: (
      ctx: { kind?: string },
      path: readonly (string | number)[],
      _room: string,
      info?: { seq: number },
    ) => path.length > 0 || ctx.kind !== 'agent' || info?.seq === 0,
  };

  it('seeds an empty room without tripping its own emit-side check', async () => {
    const relay = createRelay({ policy: seatPolicy });
    const { s } = seat(relay, 'agent', {
      policy: seatPolicy,
      ctx: { kind: 'agent' }, // the seat runs the room's policy on itself before emitting
    });
    await settle();

    expect(s.status()).toBe('live');
    s.setAtPath('title', 'from the agent');
    await settle();
    expect(s.snapshot().title).toBe('from the agent');
    s.close();
  });

  // a seat joining an established room is welcomed with a snapshot and never emits a root set,
  // so the policy that guards the root cannot get in the way of ordinary collaboration
  it('a second seat joins an established room and keeps writing leaves', async () => {
    const relay = createRelay({ policy: seatPolicy });
    const first = seat(relay, 'owner', {
      policy: seatPolicy,
      ctx: { kind: 'agent' },
    });
    await settle();
    first.s.setAtPath('title', 'established');
    await settle();

    const rejected: string[] = [];
    const late = seat(relay, 'late', {
      policy: seatPolicy,
      ctx: { kind: 'agent' },
      onEject: (reason: string) => rejected.push(reason),
    });
    await settle();
    late.s.write(() => setAtPath(late.s.doc, 'title', 'reseed'));
    await settle();

    expect(late.s.status()).toBe('live'); // a leaf write is fine
    expect(rejected).toEqual([]);
    first.s.close();
    late.s.close();
  });

  it("emit: an agent's first suppression on a missing `lint` ships two anchors + ONE entry set; absent ⇒ unchanged", async () => {
    const LEAFY = new Set([
      '["lint"]',
      '["lint","rules"]',
      '["lint","suppress"]',
    ]);
    const addedPolicy = (path: readonly (string | number)[]) =>
      LEAFY.has(JSON.stringify(path))
        ? ('leaves' as const)
        : ('whole' as const);
    const entry = {
      rule: 'r1',
      path: ['x'],
      reason: 'why',
      by: 'agent',
      at: 1,
    };
    const sent = async (leafy: boolean) => {
      const relay = createRelay();
      const inner = directTransport(relay, {
        writer: 'agent-1',
        kind: 'agent',
      });
      const envs: { path: readonly (string | number)[]; next?: unknown }[][] =
        [];
      const recording: MeshTransportFactory = () => {
        const t = inner();
        return {
          ...t,
          send: (msg: ClientMsg) => {
            if (msg.t === 'env')
              envs.push(
                msg.env.ops.map((o) => ({
                  path: o.path,
                  next: (o as { next?: unknown }).next,
                })),
              );
            t.send(msg);
          },
        };
      };
      const s = agentSeat<
        Doc & { lint?: Record<string, Record<string, unknown>> }
      >(initial(), {
        room: 'emit',
        writer: 'agent-1',
        transport: recording,
        ...(leafy ? { emit: { added: addedPolicy } } : {}),
      });
      for (let i = 0; i < 4; i++)
        await new Promise<void>((r) => setTimeout(r, 1));
      s.write(() =>
        s.doc.set({ ...s.doc(), lint: { suppress: { k: entry } } }),
      );
      for (let i = 0; i < 4; i++)
        await new Promise<void>((r) => setTimeout(r, 1));
      s.close();
      return envs.filter((ops) => ops.some((o) => o.path[0] === 'lint'));
    };
    expect(await sent(true)).toEqual([
      [
        { path: ['lint'], next: {} },
        { path: ['lint', 'suppress'], next: {} },
        { path: ['lint', 'suppress', 'k'], next: entry },
      ],
    ]);
    expect(await sent(false)).toEqual([
      [{ path: ['lint'], next: { suppress: { k: entry } } }],
    ]);
  });
});

describe('agentSeat — consensus readiness', () => {
  it('a seat declares and the relay census counts it; a seat with an outstanding write is not ready until it drains', async () => {
    const rows: RelayRow[] = [];
    const relay = createRelay({
      policy: { verifyCitations: true },
      compaction: { consensus: true },
      onRow: (_r, row) => void rows.push(row),
    });
    // a cut loop runs synchronously through the in-process relay: a frame cap ends it as a failure
    let frames = 0;
    const capped =
      (f: MeshTransportFactory): MeshTransportFactory =>
      () => {
        const t = f();
        return {
          ...t,
          send: (m: ClientMsg) => {
            if (++frames > 1000)
              throw new Error(
                'the seats sent over 1000 frames: the room cuts again and again',
              );
            t.send(m);
          },
        };
      };
    const a = seat(relay, 'agent-a', {
      transport: capped(
        directTransport(relay, { writer: 'agent-a', kind: 'agent' }),
      ),
    });
    await settle();
    const gated = gatedTransport(relay, { writer: 'agent-b', kind: 'agent' });
    const b = seat(relay, 'agent-b', { transport: capped(gated.factory) });
    await settle();
    a.s.write(() => a.s.doc.title.set('rooted'));
    await settle();
    const before = relay.room('case-1')?.instance;

    a.s.declareReady(true);
    await settle();
    expect(rows).toHaveLength(0); // b has not declared
    expect(a.s.compaction()?.ready).toHaveLength(1); // the census counts the seat

    gated.pause(); // b's echo is held back: its write stays outstanding
    b.s.write(() => b.s.doc.nested.b.set(1));
    b.s.declareReady(true);
    await settle();
    expect(b.s.acked()).toBe(false);
    expect(rows).toHaveLength(0); // pressed, but not ready while the write is outstanding
    expect(relay.room('case-1')?.instance).toBe(before);

    gated.resume(); // the echo lands: the outbox drains, b declares ready, the census cuts
    await settle();
    expect(rows).toHaveLength(1);
    expect((rows[0] as CutRow).record.reason).toBe('consensus');
    expect(relay.room('case-1')?.instance).not.toBe(before);
    expect(a.s.compaction()?.ready).toEqual([]); // a new generation releases every press
    a.s.close();
    b.s.close();
  });
});

// a direct transport whose connection can also be handed a frame the relay did not send
function injectable(relay: Relay, ctx: PrincipalCtx) {
  const inner = directTransport(relay, ctx);
  let push: ((m: ServerMsg) => void) | undefined;
  const factory: MeshTransportFactory = () => {
    const t = inner();
    const cbs = new Set<(m: ServerMsg) => void>();
    push = (m) => {
      for (const cb of [...cbs]) cb(m);
    };
    t.onMessage((m) => push?.(m));
    return {
      send: (m) => t.send(m),
      onMessage: (cb) => {
        cbs.add(cb);
        return () => cbs.delete(cb);
      },
      onClose: (cb) => t.onClose(cb),
      close: () => t.close(),
    };
  };
  return { factory, push: (m: ServerMsg) => push?.(m) };
}

describe('agentSeat: clears, waiters and callbacks', () => {
  let reported: unknown[];
  let restore: () => void;
  beforeEach(() => {
    reported = [];
    const g = globalThis as { reportError?: (e: unknown) => void };
    const prev = Object.getOwnPropertyDescriptor(g, 'reportError');
    Object.defineProperty(g, 'reportError', {
      value: (e: unknown) => reported.push(e),
      configurable: true,
      writable: true,
    });
    restore = () => {
      if (prev) Object.defineProperty(g, 'reportError', prev);
      else delete g.reportError;
    };
  });
  afterEach(() => restore());

  const outcome = (p: Promise<void>) => {
    const s: { state: string; reason?: string } = { state: 'pending' };
    p.then(
      () => (s.state = 'resolved'),
      (e: Error) => Object.assign(s, { state: 'rejected', reason: e.message }),
    );
    return s;
  };

  it('a clear rejects the waiters cleared, answers a later waiter cleared at once, resolves, and ends the seat closed', async () => {
    const relay = createRelay();
    const gated = gatedTransport(relay, { writer: 'agent', kind: 'agent' });
    const { s } = seat(relay, 'agent', { transport: gated.factory });
    await settle();
    gated.pause();
    s.write(() => s.doc.title.set('x'));
    await settle();
    expect(s.acked()).toBe(false);
    const before = outcome(s.whenAcked());
    const wipe = outcome(s.clearOutbox());
    await settle();
    expect(before).toEqual({ state: 'rejected', reason: 'cleared' });
    await expect(s.whenAcked()).rejects.toThrow('cleared');
    expect(wipe.state).toBe('resolved');
    expect(s.status()).toBe('closed');
    expect(s.acked()).toBe(false);
    s.close();
  });

  it('a close while clearing rejects the clear closed', async () => {
    const relay = createRelay();
    const { s } = seat(relay, 'agent');
    await settle();
    const wipe = outcome(s.clearOutbox());
    s.close();
    await settle();
    expect(wipe).toEqual({ state: 'rejected', reason: 'closed' });
  });

  it('a clear after an eject resolves: acked() is false, read live, and a waiter rejects cleared', async () => {
    const relay = createRelay();
    const net = injectable(relay, { writer: 'agent', kind: 'agent' });
    const ejects: string[] = [];
    const { s } = seat(relay, 'agent', {
      transport: net.factory,
      onEject: (r: string) => ejects.push(r),
    });
    await settle();
    s.write(() => s.doc.title.set('y'));
    await settle();
    expect(s.acked()).toBe(true);
    net.push({ t: 'eject', room: 'case-1', writer: 'agent', reason: 'kicked' });
    await settle();
    expect(s.status()).toBe('ejected');
    expect(ejects).toEqual(['kicked']);
    expect(s.acked()).toBe(true);
    await expect(s.clearOutbox()).resolves.toBeUndefined();
    expect(s.acked()).toBe(false);
    await expect(s.whenAcked()).rejects.toThrow('cleared');
    s.close();
    await expect(s.clearOutbox()).rejects.toThrow('closed');
  });

  it('a write after an eject turns acked() false with no notification', async () => {
    const relay = createRelay();
    const net = injectable(relay, { writer: 'agent', kind: 'agent' });
    const { s } = seat(relay, 'agent', { transport: net.factory });
    await settle();
    net.push({ t: 'eject', room: 'case-1', writer: 'agent', reason: 'kicked' });
    await settle();
    expect(s.acked()).toBe(true);
    s.write(() => s.doc.title.set('after'));
    expect(s.acked()).toBe(false);
    await expect(s.whenAcked()).rejects.toThrow('kicked');
    s.close();
  });

  it('a throwing onEject and a throwing changes listener are reported once; the other listeners still hear', async () => {
    const relay = createRelay();
    const net = injectable(relay, { writer: 'agent', kind: 'agent' });
    const { s } = seat(relay, 'agent', {
      transport: net.factory,
      onEject: () => {
        throw new Error('eject');
      },
    });
    const heard: string[] = [];
    s.changes(() => {
      throw 'listener';
    });
    s.changes((e) => heard.push(e.kind));
    const [peer] = await seats(relay, 'peer');
    peer.s.write(() => peer.s.doc.title.set('from peer'));
    await settle();
    expect(heard).toContain('change');
    expect(reported.filter((r) => r === 'listener').length).toBe(heard.length);
    net.push({ t: 'eject', room: 'case-1', writer: 'agent', reason: 'kicked' });
    await settle();
    expect(s.status()).toBe('ejected');
    expect(reported.filter((r) => r instanceof Error)).toEqual([
      new Error('eject'),
    ]);
    s.close();
    peer.s.close();
  });

  const already = (p: Promise<unknown> | undefined) =>
    p
      ? Promise.race([
          p.then(
            () => 'resolved',
            (e: Error) => `rejected:${e.message}`,
          ),
          Promise.resolve().then(() => 'open'),
        ])
      : Promise.resolve('not asked yet');

  it('a clear of a live seat tells onEject once with cleared, after the clear resolved and with the status closed; a close after it tells nothing', async () => {
    const relay = createRelay();
    const told: { reason: string; status: string; clear?: string }[] = [];
    let wipe: Promise<void> | undefined;
    const { s } = seat(relay, 'agent', {
      onEject: (reason: string) => {
        const at: (typeof told)[number] = { reason, status: s.status() };
        told.push(at);
        void already(wipe).then((c) => (at.clear = c));
      },
    });
    await settle();
    s.write(() => s.doc.title.set('x'));
    await settle();
    wipe = s.clearOutbox();
    const end = outcome(wipe);
    await settle();
    expect(end.state).toBe('resolved');
    expect(told).toEqual([
      { reason: 'cleared', status: 'closed', clear: 'resolved' },
    ]);
    s.close();
    await settle();
    expect(told.length).toBe(1);
  });

  it('an eject tells its reason once; a clear and a close after it tell nothing more', async () => {
    const relay = createRelay();
    const net = injectable(relay, { writer: 'agent', kind: 'agent' });
    const told: string[] = [];
    const { s } = seat(relay, 'agent', {
      transport: net.factory,
      onEject: (r: string) => told.push(r),
    });
    await settle();
    net.push({ t: 'eject', room: 'case-1', writer: 'agent', reason: 'kicked' });
    await settle();
    await expect(s.clearOutbox()).resolves.toBeUndefined();
    s.close();
    await settle();
    expect(told).toEqual(['kicked']);
  });

  it('an eject while a clear waits: the clear rejects with the reason, and onEject is told that reason once, after the clear settled', async () => {
    const relay = createRelay();
    const net = injectable(relay, { writer: 'agent', kind: 'agent' });
    const told: { reason: string; status: string; clear?: string }[] = [];
    let wipe: Promise<void> | undefined;
    const { s } = seat(relay, 'agent', {
      transport: net.factory,
      onEject: (reason: string) => {
        const at: (typeof told)[number] = { reason, status: s.status() };
        told.push(at);
        void already(wipe).then((c) => (at.clear = c));
      },
    });
    await settle();
    s.write(() => s.doc.title.set('x'));
    await settle();
    wipe = s.clearOutbox();
    const end = outcome(wipe);
    net.push({ t: 'eject', room: 'case-1', writer: 'agent', reason: 'kicked' });
    await settle();
    expect(end).toEqual({ state: 'rejected', reason: 'kicked' });
    expect(told).toEqual([
      { reason: 'kicked', status: 'ejected', clear: 'rejected:kicked' },
    ]);
    s.close();
  });

  it('an onEject that throws at a clear is reported once; the clear resolves and the seat ends closed', async () => {
    const relay = createRelay();
    const { s } = seat(relay, 'agent', {
      onEject: () => {
        throw 'app';
      },
    });
    await settle();
    const wipe = outcome(s.clearOutbox());
    await settle();
    expect(wipe.state).toBe('resolved');
    expect(s.status()).toBe('closed');
    expect(reported).toEqual(['app']);
    s.close();
  });
});

describe('agentSeat: its memory journal', () => {
  const outcome = (p: Promise<void>) => {
    const o: { state: string; reason?: string } = { state: 'pending' };
    p.then(
      () => (o.state = 'resolved'),
      (e: Error) => Object.assign(o, { state: 'rejected', reason: e.message }),
    );
    return o;
  };

  it('a clear after an eject resolves at once: the journal closed with the seat, the seat stays ejected, nothing more is told', async () => {
    const relay = createRelay();
    const net = injectable(relay, { writer: 'agent', kind: 'agent' });
    const ejects: string[] = [];
    const { s } = seat(relay, 'agent', {
      transport: net.factory,
      onEject: (r: string) => ejects.push(r),
    });
    await settle();
    net.push({ t: 'eject', room: 'case-1', writer: 'agent', reason: 'kicked' });
    await settle();
    const wipe = outcome(s.clearOutbox());
    await Promise.resolve();
    expect(wipe.state).toBe('resolved');
    await settle();
    expect(s.status()).toBe('ejected');
    expect(ejects).toEqual(['kicked']);
    expect(s.acked()).toBe(false);
    await expect(s.whenAcked()).rejects.toThrow('cleared');
  });

  it('a clear and a close at any microtask of the start: every promise settles, and the seat ends closed', async () => {
    for (let k = 0; k <= 14; k++) {
      const relay = createRelay();
      const { s } = seat(relay, 'agent');
      s.write(() => s.doc.title.set('held'));
      for (let i = 0; i < k; i++) await Promise.resolve();
      const wipe = outcome(s.clearOutbox());
      const acked = outcome(s.whenAcked());
      await Promise.resolve();
      await Promise.resolve();
      s.close();
      await settle();
      expect(wipe.state).not.toBe('pending');
      if (wipe.state === 'rejected') expect(wipe.reason).toBe('closed');
      // a waiter asked while the seat clears is answered cleared at once
      expect(acked.state).toBe('rejected');
      if (wipe.state === 'resolved') expect(acked.reason).toBe('cleared');
      else expect(['cleared', 'closed']).toContain(acked.reason);
      expect(s.status()).toBe('closed');
      expect(s.acked()).toBe(false);
    }
  });
});

describe('agentSeat: inside onEject the seat reads as ended', () => {
  const outcome = (p: Promise<void>) => {
    const o: { state: string; reason?: string } = { state: 'pending' };
    p.then(
      () => (o.state = 'resolved'),
      (e: Error) => Object.assign(o, { state: 'rejected', reason: e.message }),
    );
    return o;
  };

  type Seat = ReturnType<typeof seat>['s'];
  const reads = (s: Seat) => ({
    status: s.status(),
    acked: s.acked(),
    peers: s.peers().map((p) => p.writer),
    conflicts: s.conflicts().length,
    unstored: s.unstored().length,
    stable: s.stableSnapshot(),
  });

  async function insideAndAfter(
    ending: (s: Seat, net: ReturnType<typeof injectable>) => void,
  ) {
    const relay = createRelay();
    const net = injectable(relay, { writer: 'agent', kind: 'agent' });
    const inside: ReturnType<typeof reads>[] = [];
    let askedInside: ReturnType<typeof outcome> | undefined;
    const { s } = seat(relay, 'agent', {
      transport: net.factory,
      onEject: () => {
        inside.push(reads(s));
        askedInside = outcome(s.whenAcked());
      },
    });
    await settle();
    const [peer] = await seats(relay, 'peer');
    peer.s.setPresence({ name: 'P' });
    s.write(() => s.doc.title.set('mine'));
    await settle();
    expect(s.peers().map((p) => p.writer)).toEqual(['peer']);
    expect(s.status()).toBe('live');
    ending(s, net);
    await settle();
    const after = reads(s);
    const askedAfter = outcome(s.whenAcked());
    await settle();
    s.close();
    peer.s.close();
    return { inside, after, askedInside, askedAfter };
  }

  it('an eject: inside onEject every read answers as it does after it', async () => {
    const r = await insideAndAfter((_s, net) =>
      net.push({
        t: 'eject',
        room: 'case-1',
        writer: 'agent',
        reason: 'kicked',
      }),
    );
    expect(r.after.status).toBe('ejected');
    expect(r.after.peers).toEqual([]);
    expect(r.inside).toEqual([r.after]);
    expect(r.askedInside).toEqual(r.askedAfter);
  });

  it('an outdated ending: inside onEject every read answers as it does after it', async () => {
    const r = await insideAndAfter((_s, net) =>
      net.push({ t: 'reject', room: 'case-1', reason: 'schema' } as ServerMsg),
    );
    expect(r.after.status).toBe('ejected');
    expect(r.inside).toEqual([r.after]);
    expect(r.askedInside).toEqual(r.askedAfter);
  });

  it('a clear: inside onEject every read answers as it does after it, the status closed', async () => {
    const r = await insideAndAfter((s) => void s.clearOutbox());
    expect(r.after.status).toBe('closed');
    expect(r.after.peers).toEqual([]);
    expect(r.inside).toEqual([r.after]);
    expect(r.askedInside).toEqual(r.askedAfter);
    expect(r.askedAfter).toEqual({ state: 'rejected', reason: 'cleared' });
  });
});
