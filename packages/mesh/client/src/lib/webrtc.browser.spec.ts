import { store } from '@mmstack/primitives';

import { rtcPeerConnector } from './peer-links';
import {
  freshRoom,
  peerScope,
  relaySocket,
  relayStats,
  until,
} from './testing/browser';
import { webSocketTransport } from './transport';
import { webRtcMesh } from './webrtc-mesh';

type Doc = { text: string };

// Two peers converging over a real RTCPeerConnection data channel (real SDP, ICE and DTLS);
// the unit suite runs webRtcMesh over a fake channel hub. The node relay only signals: the
// state must travel peer to peer.
describe('webRtcMesh over a real RTCPeerConnection', () => {
  it('two peers open a data channel, converge both ways, and the relay only signals', async () => {
    const room = freshRoom('webrtc');
    const join = (writer: string) => {
      const injector = peerScope();
      const doc = store<Doc>({ text: '' }, { injector });
      const mesh = webRtcMesh(doc, {
        room,
        writer,
        signaling: webSocketTransport(relaySocket(writer)),
        connector: rtcPeerConnector(),
        injector,
      });
      return { injector, doc, mesh };
    };

    // alice is in the room first, so bob's welcome already lists her
    const alice = join('alice');
    await until(alice.mesh.status, (s) => s === 'live', 10_000, 'alice live');
    const bob = join('bob');
    await until(bob.mesh.status, (s) => s === 'live', 10_000, 'bob live');

    // a data channel opens only after offer/answer, ICE and DTLS succeed
    await until(
      () => alice.mesh.peers().length,
      (n) => n === 1,
      20_000,
      'alice peers',
    );
    await until(
      () => bob.mesh.peers().length,
      (n) => n === 1,
      20_000,
      'bob peers',
    );
    expect(alice.mesh.peers()).toEqual([bob.mesh.origin]);
    expect(bob.mesh.peers()).toEqual([alice.mesh.origin]);

    alice.doc.text.set('hello P2P');
    await until(bob.doc.text, (t) => t === 'hello P2P', 15_000, 'bob text');

    bob.doc.text.set('hi from bob');
    await until(
      alice.doc.text,
      (t) => t === 'hi from bob',
      15_000,
      'alice text',
    );

    const stats = await relayStats(room);
    expect(stats.signal).toBeGreaterThan(0);
    expect(stats.env).toBe(0);

    alice.injector.destroy();
    bob.injector.destroy();
  }, 60_000);
});
