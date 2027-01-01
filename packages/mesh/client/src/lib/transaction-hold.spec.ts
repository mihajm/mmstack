import { TestBed } from '@angular/core/testing';
import { createRelay, type Relay } from '@mmstack/mesh-protocol';
import {
  createTransaction,
  isHolding,
  store,
  transactionHold,
  type WritableSignalStore,
} from '@mmstack/primitives/core';
import { agentSeat } from './agent-seat';
import { meshSync } from './mesh-sync';
import { pairHub } from './testing/pair-hub';
import { directTransport } from './transport';
import { webRtcMesh } from './webrtc-mesh';

type Doc = { title: string; v: number };
type Shown = WritableSignalStore<Doc>;
const initial = (): Doc => ({ title: '', v: 0 });
const room = 'hold';
const transport = (relay: Relay, writer: string) =>
  directTransport(relay, { writer });

const settle = async (): Promise<void> => {
  for (let i = 0; i < 30; i++) {
    await Promise.resolve();
    TestBed.tick();
  }
};

/** Two replicas of one document, each on the same kind of sync and given a hold. */
const kinds: Record<string, (relay: Relay, writer: string) => Shown> = {
  meshSync: (relay, writer) => {
    const doc = store<Doc>(initial());
    const hold = transactionHold();
    meshSync(doc, { room, writer, transport: transport(relay, writer), hold });
    return doc;
  },
  agentSeat: (relay, writer) =>
    agentSeat<Doc>(initial(), {
      room,
      writer,
      transport: transport(relay, writer),
      hold: transactionHold(),
    }).doc as unknown as Shown,
};
const overRtc = () => {
  const hub = pairHub();
  return (relay: Relay, writer: string): Shown => {
    const doc = store<Doc>(initial());
    webRtcMesh(doc, {
      room,
      writer,
      origin: writer,
      signaling: transport(relay, writer),
      connector: hub.connectorFor(writer),
      hold: transactionHold(),
    });
    return doc;
  };
};

describe('a sync of the mesh given a hold', () => {
  it.each(['meshSync', 'agentSeat', 'webRtcMesh'])(
    '%s sends what a transaction wrote once it ends well, and nothing of one that aborts',
    async (kind) => {
      const relay = createRelay();
      const make = kinds[kind] ?? overRtc();
      const [here, there] = TestBed.runInInjectionContext(() => [
        make(relay, 'a'),
        make(relay, 'b'),
      ]);
      await settle();
      here.v.set(1);
      await settle();
      expect(there.v()).toBe(1);

      const seen: string[] = [];
      const look = () => seen.push(`${there.title()} ${there.v()}`);
      const txn = createTransaction();
      txn.enter(() => here.title.set('draft'));
      await settle();
      look();
      expect(isHolding(here)).toBe(true);
      txn.clear();
      await settle();
      look();
      const seq = relay.room(room)?.seq;
      const other = createTransaction();
      other.enter(() => here.v.set(2));
      await settle();
      look();
      other.restore();
      await settle();
      look();
      expect(seen).toEqual([' 1', 'draft 1', 'draft 1', 'draft 1']);
      expect([here(), relay.room(room)?.seq]).toEqual([
        { title: 'draft', v: 1 },
        seq,
      ]);
    },
  );

  it('a seat gives no stable snapshot while its document shows what is kept back', async () => {
    const relay = createRelay();
    const seat = agentSeat<Doc>(initial(), {
      room,
      writer: 'a',
      transport: transport(relay, 'a'),
      hold: transactionHold(),
    });
    await settle();
    seat.write(() => seat.doc.v.set(1));
    await settle();
    expect(seat.stableSnapshot()?.doc).toEqual({ title: '', v: 1 });
    const txn = createTransaction();
    txn.enter(() => seat.doc.v.set(2));
    await settle();
    expect(seat.stableSnapshot()).toBeNull();
    txn.restore();
    await settle();
    expect(seat.stableSnapshot()?.doc).toEqual({ title: '', v: 1 });
    seat.close();
  });
});
