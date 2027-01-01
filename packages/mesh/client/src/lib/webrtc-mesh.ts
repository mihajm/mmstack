import {
  inject,
  Injector,
  type Signal,
  type WritableSignal,
} from '@angular/core';
import {
  createConvergingApply,
  opSync,
  type DiffOpsOptions,
  type MergePolicyEntry,
  type OpEnvelope,
  type OpSyncCheckpoint,
  type OpSyncOptions,
  type TransactionHold,
} from '@mmstack/primitives/core';
import {
  defaultPeerChannels,
  peerLinks,
  type PeerChannelSpec,
  type PeerConnector,
  type PeerLinks,
} from './peer-links';
import type { MeshTransportFactory } from './transport';

export {
  rtcPeerConnector,
  type DataChannelLike,
  type PeerConnector,
} from './peer-links';

type P2PMsg =
  | { t: 'hello'; wm: Record<string, number> }
  // the full checkpoint (root + register state + watermark), NOT a bare value: the covered
  // side must inherit supersession state or already-superseded stragglers would resurrect
  | { t: 'state'; state: OpSyncCheckpoint<object> }
  | { t: 'uptodate' }
  | { t: 'env'; env: OpEnvelope };

export type WebRtcMeshOptions = {
  readonly room: string;
  readonly writer: string;
  /**
   * This replica's origin, its identity in the room; defaults to a random id per instance, which
   * is right for almost every app. An origin given here must be new for every page load: its writes are
   * numbered from 1 each time, and peers that hold writes of an earlier life take the new ones for
   * those and drop them. A user or a device that comes back is what `writer` is for. When a peer holds
   * more writes of this origin than this replica made, the mesh says so with `console.error` and
   * closes.
   */
  readonly origin?: string;
  /** Signaling path to the relay (ws or direct) — data flows peer-to-peer. */
  readonly signaling: MeshTransportFactory;
  /** Peer link factory; defaults to {@link rtcPeerConnector}. Injectable for tests. */
  readonly connector?: PeerConnector;
  /**
   * Further channels every link carries beside the mesh's own reliable one, for consumers
   * that share the links (`rtcPresence`, say). Reach them through {@link WebRtcMeshRef.links}.
   */
  readonly channels?: readonly PeerChannelSpec[];
  readonly policies?: readonly MergePolicyEntry[];
  readonly policyVersion?: number;
  readonly injector?: Injector;
  /** How local writes are diffed into ops (forwarded to `opSync`; see `DiffOpsOptions`). Absent: as before. */
  readonly emit?: DiffOpsOptions;
  /**
   * With `transactionHold()`, what a transaction writes on the store is kept back until the
   * transaction ends, and nobody else sees a write that is aborted (forwarded to `opSync`). Absent: it is
   * sent as it is made, with a warning in dev mode; `false`: the same with no warning. Every sync of a
   * store wants the same.
   */
  readonly hold?: TransactionHold | false;
};

export type WebRtcMeshRef = {
  /** This replica's origin: what other peers see this side as, in `peers` and on the wire. */
  readonly origin: string;
  readonly status: Signal<'connecting' | 'live'>;
  /** Origins with an OPEN data channel. */
  readonly peers: Signal<readonly string[]>;
  /** The links the mesh runs on; other channels asked for in `channels` are sent on these. */
  readonly links: PeerLinks;
  close(): void;
};

type Claim = Record<string, number>;

/** The higher of two claims, origin by origin. */
const highest = (a: Claim, b: Claim): Claim => {
  const out = { ...a };
  for (const [o, v] of Object.entries(b)) out[o] = Math.max(out[o] ?? 0, v);
  return out;
};

/** Writes of an origin are missing after `held`; from `from` on they are held again, up to `last`. */
type Hole = {
  readonly held: number;
  readonly from: number;
  readonly last: OpEnvelope;
};

/**
 * A replica that others catch up with directly, with no relay that keeps the history. What it says it
 * holds is true, as a claim stops at the first missing version, and a state it is given is joined
 * with its own, so neither side loses a write the other lacks. `tab-sync.ts` in
 * `@mmstack/primitives` has the same function: a change goes into both.
 */
function peerReplica<T extends object>(
  source: WritableSignal<T>,
  opt: Omit<OpSyncOptions, 'onGap'>,
) {
  const holes = new Map<string, Hole>();
  const met = new Set<string>();
  let missingAfter: number | undefined;
  const sync = opSync(source, {
    ...opt,
    onGap: (_origin, expected) => (missingAfter = expected - 1),
  });

  const heldOf = (origin: string): number | undefined =>
    sync.watermark()[origin];

  const withHoles = (wm: Claim): Claim => {
    for (const [o, { held }] of holes) wm[o] = held;
    return wm;
  };

  return {
    sync,
    /** Per origin, the version up to which this replica holds every write. */
    claim: (): Claim => withHoles(sync.watermark()),
    hasHoles: (): boolean => holes.size > 0,
    /** Whether this replica holds a write that a peer with this claim may lack. */
    holdsBeyond: (claim: Claim): boolean =>
      Object.entries(sync.watermark()).some(([o, v]) => v > (claim[o] ?? 0)),
    isBehind: (claim: Claim): boolean => {
      const mine = withHoles(sync.watermark());
      return Object.entries(claim).some(([o, v]) => v > (mine[o] ?? 0));
    },
    /** Takes an envelope in; `true` when it shows that writes before it are missing. */
    receive: (env: OpEnvelope): boolean => {
      const from = env.origin;
      const isFirst =
        from !== sync.origin && !met.has(from) && heldOf(from) === undefined;
      // on a bus that delivers at once, another envelope can be taken inside this call
      const outer = missingAfter;
      missingAfter = undefined;
      let held: number | undefined;
      try {
        sync.receive(env);
        held = missingAfter;
      } finally {
        missingAfter = outer;
      }
      if (from === sync.origin) return false;
      if (isFirst) {
        if (heldOf(from) !== env.version) return false; // refused
        if (env.version > 1) held = 0;
      }
      met.add(from);
      const hole = holes.get(from);
      if (held !== undefined)
        holes.set(from, {
          held: hole?.held ?? held,
          from: env.version,
          last: env,
        });
      else if (hole && heldOf(from) === env.version)
        holes.set(from, { ...hole, last: env });
      return held !== undefined;
    },
    /**
     * All this replica holds. The claim of the state stops at a hole, so the last write above each
     * goes after it: that tells the peer it holds more than the claim says.
     */
    answer: (): {
      readonly state: OpSyncCheckpoint<T>;
      readonly above: readonly OpEnvelope[];
    } => {
      const state = sync.snapshot();
      return {
        state: { ...state, wm: withHoles({ ...state.wm }) },
        above: [...holes.values()].map(({ last }) => last),
      };
    },
    /**
     * Joins a peer's state with what this replica holds. A value nobody wrote is in no register: it is
     * taken from the peer when the peer holds all this replica does, or when `takesBase` is set.
     */
    join: (state: OpSyncCheckpoint<object>, takesBase = false): void => {
      const mine = sync.snapshot();
      const holdsAll = Object.entries(mine.wm).every(
        ([o, v]) => (state.wm[o] ?? 0) >= v,
      );
      let { registers } = state;
      if (mine.registers.length) {
        const both = createConvergingApply();
        both.load(mine.registers);
        both.load(registers);
        registers = both.checkpoint();
      }
      sync.hydrate({
        ...state,
        root: holdsAll || takesBase ? (state.root as T) : mine.root,
        registers,
        wm: highest(mine.wm, state.wm),
      });
      for (const [o, hole] of [...holes]) {
        const held = Math.max(hole.held, state.wm[o] ?? 0);
        if (held >= hole.from - 1) holes.delete(o);
        else holes.set(o, { ...hole, held });
      }
    },
  };
}

const RETRY_MIN_MS = 250;
const RETRY_MAX_MS = 30_000;

/**
 * Peer-to-peer mesh sync: the relay only signals
 * and tracks membership; envelopes flow over WebRTC data channels and converge via the
 * per-path register map. Catch-up is pairwise: on channel open both sides exchange
 * watermarks, and a side that holds a write the other may lack sends its FULL checkpoint (root +
 * per-path register state + watermark). The other joins it with its own, so supersession and
 * precedence carry over intact and neither side loses a write: a late joiner is indistinguishable
 * from a peer that saw every envelope, and two peers that each wrote while apart both end with both.
 * A watermark stops at the first write a peer lacks, so a hole is never passed on as held.
 *
 * Peers catch up again when a write shows that earlier ones are missing, when a link closes (the
 * peer that left may have reached only some), and after a send or a receive that threw, which is
 * tried again with a growing pause. A value nobody wrote is in no register and is not exchanged between
 * two sides that both wrote: start every peer from the same initial value.
 *
 * There is no relay admission here: no sequence, no generation, no refusals. Beside a
 * relay-backed session over the same document a peer channel may hand on only envelopes the
 * relay has sequenced, never a peer's own unacknowledged writes.
 */
export function webRtcMesh<T extends object>(
  source: WritableSignal<T>,
  opt: WebRtcMeshOptions,
): WebRtcMeshRef {
  const injector = opt.injector ?? inject(Injector);
  const meshChannel = defaultPeerChannels[0];
  let closed = false;

  const replica = peerReplica(source, {
    writer: opt.writer,
    origin: opt.origin,
    policies: opt.policies,
    policyVersion: opt.policyVersion,
    injector,
    emit: opt.emit,
    hold: opt.hold,
  });
  const { sync } = replica;

  // subscribe before signaling starts: a link can open, and its first frame arrive, while
  // the hello is still being answered
  const links = peerLinks({
    room: opt.room,
    origin: sync.origin,
    signaling: opt.signaling,
    connector: opt.connector,
    channels: [
      meshChannel,
      ...(opt.channels ?? []).filter((c) => c.label !== meshChannel.label),
    ],
    policyVersion: opt.policyVersion,
    autoConnect: false,
    injector,
  });

  // peers whose mesh channel is open, and those of them with an answer still to come
  const open = new Set<string>();
  const asked = new Set<string>();

  // what a send or a receive that threw left to do
  const owesState = new Set<string>();
  const owesHello = new Set<string>();
  let couldNotTake = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryMs = RETRY_MIN_MS;
  let isReported = false;

  const report = (what: string, error: unknown): void => {
    if (isReported) return;
    isReported = true;
    console.error(
      `[@mmstack/mesh] webRtcMesh "${opt.room}": ${what}. It is tried again until it works; until then the peers can show different values.`,
      error,
    );
  };

  const retry = (): void => {
    retryTimer = undefined;
    const states = [...owesState];
    const hellos = new Set([...owesHello, ...states]);
    owesState.clear();
    owesHello.clear();
    for (const p of hellos) hello(p);
    for (const p of states) sendState(p);
    if (owesState.size || owesHello.size) return;
    isReported = false;
    if (!couldNotTake) retryMs = RETRY_MIN_MS;
  };

  const armRetry = (): void => {
    if (closed || retryTimer !== undefined) return;
    retryTimer = setTimeout(retry, retryMs);
    retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
  };

  const send = (
    to: Iterable<string>,
    messages: () => readonly P2PMsg[],
  ): void => {
    let frames: readonly string[] | undefined;
    for (const p of [...to]) {
      try {
        frames ??= messages().map((m) => JSON.stringify(m));
        for (const frame of frames) links.send(p, frame);
      } catch (error) {
        report('a message to a peer could not be sent', error);
        owesState.add(p);
        armRetry();
      }
    }
  };

  const hello = (to: string): void => {
    asked.add(to);
    send([to], () => [{ t: 'hello', wm: replica.claim() }]);
  };

  /** Asks unless an answer is still to come: links keep order, so it tells what `to` holds by now. */
  const ask = (to: string): void => {
    if (!asked.has(to)) hello(to);
  };

  const sendState = (to: string): void =>
    send([to], () => {
      const { state, above } = replica.answer();
      return [
        { t: 'state', state },
        ...above.map((env): P2PMsg => ({ t: 'env', env })),
      ];
    });

  const endIfReused = (heldByPeer: number | undefined): boolean => {
    const own = sync.watermark()[sync.origin] ?? 0;
    if ((heldByPeer ?? 0) <= own) return false;
    console.error(
      `[@mmstack/mesh] webRtcMesh "${opt.room}": a peer holds ${heldByPeer} writes of origin "${sync.origin}", and this replica made ${own}. The origin was used before, by an earlier page load or by another live one, so peers would drop what is written here. The mesh is closed, and edits stay on this side. Leave \`origin\` out, or give every page load a new one.`,
    );
    unsubLocal();
    close();
    return true;
  };

  const handlePeerMsg = (from: string, msg: P2PMsg): void => {
    switch (msg.t) {
      case 'hello':
        if (endIfReused(msg.wm[sync.origin])) return;
        if (replica.holdsBeyond(msg.wm)) sendState(from);
        else send([from], () => [{ t: 'uptodate' }]);
        if (replica.isBehind(msg.wm)) ask(from);
        return;
      case 'state':
        asked.delete(from);
        if (endIfReused(msg.state.wm[sync.origin])) return;
        replica.join(msg.state);
        couldNotTake = false;
        retryMs = RETRY_MIN_MS;
        return;
      case 'uptodate':
        asked.delete(from);
        return;
      case 'env': {
        const { env } = msg;
        if (env.origin === sync.origin && endIfReused(env.version)) return;
        if (!replica.receive(env)) return;
        if (env.origin === from) ask(from);
        // one passed on came right after all that peer holds: the others are asked, also one whose
        // answer is still to come, for it can have been given before this write
        else for (const p of [...open]) if (p !== from) hello(p);
        return;
      }
    }
  };

  links.onOpen((origin, channel) => {
    if (channel !== meshChannel.label) return;
    open.add(origin);
    hello(origin);
  });
  links.onClose((origin) => {
    asked.delete(origin);
    owesState.delete(origin);
    owesHello.delete(origin);
    if (!open.delete(origin) || closed) return;
    // the peer that left may have reached only some of the others
    for (const p of [...open]) {
      hello(p);
      // a watermark does not say what is held above a hole
      if (replica.hasHoles()) sendState(p);
    }
  });
  links.onMessage((origin, frame, channel) => {
    if (closed || channel !== meshChannel.label) return;
    let msg: P2PMsg | null;
    try {
      msg = JSON.parse(frame) as P2PMsg | null;
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    try {
      handlePeerMsg(origin, msg);
    } catch (error) {
      report('what a peer sent could not be taken in', error);
      couldNotTake = true;
      owesHello.add(origin);
      armRetry();
    }
  });

  const unsubLocal = sync.subscribe((env) =>
    send(open, () => [{ t: 'env', env }]),
  );

  const close = (): void => {
    if (closed) return;
    closed = true;
    clearTimeout(retryTimer);
    try {
      // destroy drains the outbox: the links stay until it has been sent
      sync.destroy();
    } finally {
      unsubLocal();
      links.close();
    }
  };

  // a relay reject ends the links; the mesh ends with them
  links.onEnd(close);
  links.connect();

  return {
    origin: sync.origin,
    status: links.status,
    peers: links.peers,
    links,
    close,
  };
}
