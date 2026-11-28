import { peerLinks, rtcPeerConnector, type PeerConnector } from './peer-links';
import { presenceChannel, rtcPresence } from './rtc-presence';
import {
  freshRoom,
  peerScope,
  relaySocket,
  relayStats,
  until,
} from './testing/browser';
import { webSocketTransport } from './transport';

type Point = { x: number; y: number };

/** The real connector, recording every RTCPeerConnection it builds for this one peer. */
function trackedConnector(pcs: RTCPeerConnection[]): PeerConnector {
  const inner = rtcPeerConnector();
  return (o) => {
    const Native = globalThis.RTCPeerConnection;
    globalThis.RTCPeerConnection = class extends Native {
      constructor(...args: ConstructorParameters<typeof Native>) {
        super(...args);
        pcs.push(this);
      }
    };
    try {
      return inner(o);
    } finally {
      globalThis.RTCPeerConnection = Native;
    }
  };
}

function joinPresence(room: string, origin: string, pcs: RTCPeerConnection[]) {
  const injector = peerScope();
  const links = peerLinks({
    room,
    origin,
    signaling: webSocketTransport(relaySocket(origin)),
    connector: trackedConnector(pcs),
    channels: [presenceChannel],
    injector,
  });
  // the relay's membership, not the link, decides who is present
  const presence = rtcPresence<Point>(links, {
    roster: links.onMembers,
    injector,
  });
  return { injector, links, presence, pcs };
}

async function linkedPair(room: string) {
  // alice joins first so bob's welcome already lists her
  const alice = joinPresence(room, 'alice', []);
  await until(alice.links.status, (s) => s === 'live', 10_000, 'alice live');
  const bob = joinPresence(room, 'bob', []);
  await until(bob.links.status, (s) => s === 'live', 10_000, 'bob live');
  await until(
    () => alice.links.peers().length,
    (n) => n === 1,
    20_000,
    'alice peers',
  );
  await until(
    () => bob.links.peers().length,
    (n) => n === 1,
    20_000,
    'bob peers',
  );
  return { alice, bob };
}

// Pointer-like values over a lossy RTCPeerConnection data channel (real SDP, ICE and DTLS);
// the unit suite runs rtcPresence over an in-memory hub. The relay carries signaling and the
// roster only.
describe('rtcPresence over a real RTCPeerConnection', () => {
  it('a value set on one peer shows on the other, and goes when that peer leaves', async () => {
    const room = freshRoom('rtc-presence');
    const { alice, bob } = await linkedPair(room);

    alice.presence.set({ x: 40, y: 40 });
    alice.presence.set({ x: 120, y: 90 });
    await until(
      () => bob.presence.peers().get('alice'),
      (p) => p?.x === 120 && p.y === 90,
      15_000,
      'alice on bob',
    );

    const stats = await relayStats(room);
    expect(stats.signal).toBeGreaterThan(0);
    expect(stats.presence).toBe(0);
    expect(stats.env).toBe(0);

    alice.injector.destroy();
    await until(
      () => bob.presence.peers().has('alice'),
      (has) => !has,
      15_000,
      'alice gone from bob',
    );

    bob.injector.destroy();
  }, 60_000);

  it('a link closed under one side is rebuilt, and values flow again', async () => {
    const room = freshRoom('rtc-presence-rebuild');
    const { alice, bob } = await linkedPair(room);

    alice.presence.set({ x: 120, y: 90 });
    await until(
      () => bob.presence.peers().get('alice')?.x,
      (x) => x === 120,
      15_000,
      'first value',
    );

    const before = { alice: alice.pcs.length, bob: bob.pcs.length };
    // behind the links' back: alice's connector may hear nothing from its own close()
    for (const pc of alice.pcs) pc.close();

    // bob sees ICE consent expire, restarts ICE once, gives up and rebuilds; his announce
    // makes alice rebuild her end
    await until(
      () => bob.pcs.length,
      (n) => n > before.bob,
      90_000,
      'bob rebuilt',
    );
    await until(
      () => alice.pcs.length,
      (n) => n > before.alice,
      90_000,
      'alice rebuilt',
    );
    await until(
      () => bob.links.peers().length,
      (n) => n === 1,
      90_000,
      'bob relinked',
    );
    await until(
      () => alice.links.peers().length,
      (n) => n === 1,
      90_000,
      'alice relinked',
    );

    alice.presence.set({ x: 200, y: 150 });
    await until(
      () => bob.presence.peers().get('alice'),
      (p) => p?.x === 200 && p.y === 150,
      15_000,
      'value after rebuild',
    );

    alice.injector.destroy();
    bob.injector.destroy();
  }, 180_000);
});
