import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  defaultPeerChannels,
  rtcPeerConnector,
  type PeerChannelSpec,
} from './peer-links';

type FakeDc = ReturnType<typeof fakeDc>;
const fakeDc = (label: string) => ({
  label,
  readyState: 'connecting' as RTCDataChannelState,
  send: vi.fn((frame: string) => void frame),
  close: vi.fn(),
  onopen: null as (() => void) | null,
  onclose: null as (() => void) | null,
  onmessage: null as ((e: { data: unknown }) => void) | null,
});

/** A stand-in for `RTCPeerConnection`: settable states, spied methods, handlers fired by hand. */
class FakePc {
  static made: FakePc[] = [];
  iceConnectionState: RTCIceConnectionState = 'new';
  connectionState: RTCPeerConnectionState = 'new';
  signalingState: RTCSignalingState = 'stable';
  localDescription = { type: 'offer', sdp: 'local' };
  oniceconnectionstatechange: (() => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  onicecandidate: ((e: unknown) => void) | null = null;
  onnegotiationneeded: (() => void) | null = null;
  ondatachannel: ((e: unknown) => void) | null = null;
  restartIce = vi.fn();
  setRemoteDescription = vi.fn(
    async (description: unknown) => void description,
  );
  setLocalDescription = vi.fn(async () => undefined);
  addIceCandidate = vi.fn(async (candidate: unknown) => void candidate);
  close = vi.fn(() => {
    this.signalingState = 'closed';
  });
  createDataChannel = vi.fn((label: string, init?: RTCDataChannelInit) => {
    void init;
    return fakeDc(label);
  });
  constructor(readonly config?: RTCConfiguration) {
    FakePc.made.push(this);
  }
  ice(state: RTCIceConnectionState): void {
    this.iceConnectionState = state;
    this.oniceconnectionstatechange?.();
  }
  conn(state: RTCPeerConnectionState): void {
    this.connectionState = state;
    this.onconnectionstatechange?.();
  }
}

function build(
  opt: {
    config?: RTCConfiguration;
    iceServers?: Parameters<
      ReturnType<typeof rtcPeerConnector>
    >[0]['iceServers'];
  } = {},
) {
  const link = rtcPeerConnector(opt.config)({
    remote: 'b',
    polite: false,
    sendSignal: () => undefined,
    channels: defaultPeerChannels,
    ...(opt.iceServers ? { iceServers: opt.iceServers } : {}),
  });
  const pc = FakePc.made[FakePc.made.length - 1];
  const gone = vi.fn();
  link.onClose?.(gone);
  return { link, pc, gone };
}

describe('rtcPeerConnector failure handling', () => {
  beforeEach(() => {
    FakePc.made = [];
    vi.stubGlobal('RTCPeerConnection', FakePc);
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('restarts ICE on the first failure and reports the link gone on the second', () => {
    const { pc, gone } = build();
    pc.ice('failed');
    expect(pc.restartIce).toHaveBeenCalledTimes(1);
    expect(gone).not.toHaveBeenCalled();
    pc.ice('failed');
    expect(pc.restartIce).toHaveBeenCalledTimes(1);
    expect(gone).toHaveBeenCalledTimes(1);
    pc.ice('failed');
    expect(gone).toHaveBeenCalledTimes(1);
  });

  it('a connected period between failures earns a fresh restart', () => {
    const { pc, gone } = build();
    pc.ice('failed');
    pc.ice('connected');
    pc.ice('failed');
    expect(pc.restartIce).toHaveBeenCalledTimes(2);
    expect(gone).not.toHaveBeenCalled();
  });

  it('a disconnect that recovers within the grace does nothing', () => {
    const { pc, gone } = build();
    pc.ice('disconnected');
    vi.advanceTimersByTime(4999);
    pc.ice('connected');
    vi.advanceTimersByTime(60_000);
    expect(pc.restartIce).not.toHaveBeenCalled();
    expect(gone).not.toHaveBeenCalled();
  });

  it('a disconnect that lasts the grace restarts ICE', () => {
    const { pc, gone } = build();
    pc.ice('disconnected');
    vi.advanceTimersByTime(4999);
    expect(pc.restartIce).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(pc.restartIce).toHaveBeenCalledTimes(1);
    expect(gone).not.toHaveBeenCalled();
  });

  it('a closed connection reports the link gone', () => {
    const { pc, gone } = build();
    pc.conn('closed');
    expect(gone).toHaveBeenCalledTimes(1);
  });

  it('close() clears the grace timer', () => {
    const { link, pc, gone } = build();
    pc.ice('disconnected');
    link.close();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(60_000);
    expect(pc.restartIce).not.toHaveBeenCalled();
    expect(gone).not.toHaveBeenCalled();
  });

  it('a signal after close() touches nothing and does not reject', async () => {
    const { link, pc } = build();
    link.close();
    await expect(
      link.signal({
        description: { type: 'offer', sdp: 'remote' },
      }) as unknown as Promise<void>,
    ).resolves.toBeUndefined();
    await link.signal({ ice: { candidate: 'x' } });
    expect(pc.setRemoteDescription).not.toHaveBeenCalled();
    expect(pc.setLocalDescription).not.toHaveBeenCalled();
    expect(pc.addIceCandidate).not.toHaveBeenCalled();
  });

  it('a rejected remote description reports the link gone once, without an unhandled rejection', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { link, pc, gone } = build();
    pc.setRemoteDescription.mockRejectedValue(new Error('bad sdp'));
    await expect(
      link.signal({
        description: { type: 'answer', sdp: 'remote' },
      }) as unknown as Promise<void>,
    ).resolves.toBeUndefined();
    await link.signal({ description: { type: 'answer', sdp: 'again' } });
    expect(gone).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('a rejected local offer reports the link gone', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { pc, gone } = build();
    pc.setLocalDescription.mockRejectedValue(new Error('no offer'));
    await (pc.onnegotiationneeded as unknown as () => Promise<void>)();
    expect(gone).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('relay-issued ICE servers replace the static list; without them the static config stands', () => {
    const config: RTCConfiguration = {
      iceServers: [{ urls: 'stun:static.example' }],
      iceTransportPolicy: 'relay',
    };
    const issued = [
      { urls: ['turn:relay.example'], username: 'u', credential: 'c' },
    ] as const;
    const { pc } = build({ config, iceServers: issued });
    expect(pc.config).toEqual({
      iceServers: [
        { urls: ['turn:relay.example'], username: 'u', credential: 'c' },
      ],
      iceTransportPolicy: 'relay',
    });
    const { pc: plain } = build({ config });
    expect(plain.config).toBe(config);
  });

  it('passes a string `urls` through unchanged', () => {
    const { pc } = build({ iceServers: [{ urls: 'turn:x' }] });
    expect(pc.config?.iceServers?.[0].urls).toBe('turn:x');
  });

  it('`completed` counts as connected: a later failure earns a fresh restart', () => {
    const { pc, gone } = build();
    pc.ice('failed');
    pc.ice('completed');
    pc.ice('failed');
    expect(pc.restartIce).toHaveBeenCalledTimes(2);
    expect(gone).not.toHaveBeenCalled();
  });

  it('a recovery ends the grace: a later disconnect waits a full grace of its own', () => {
    const { pc } = build();
    pc.ice('disconnected');
    vi.advanceTimersByTime(1000);
    pc.ice('connected');
    vi.advanceTimersByTime(3000);
    pc.ice('disconnected');
    vi.advanceTimersByTime(1000);
    expect(pc.restartIce).not.toHaveBeenCalled();
    vi.advanceTimersByTime(4000);
    expect(pc.restartIce).toHaveBeenCalledTimes(1);
  });

  it('a failure during the grace restarts once and the grace does not count a second failure', () => {
    const { pc, gone } = build();
    pc.ice('disconnected');
    pc.ice('failed');
    vi.advanceTimersByTime(5000);
    expect(pc.restartIce).toHaveBeenCalledTimes(1);
    expect(gone).not.toHaveBeenCalled();
  });

  it('the grace starts at the disconnect, not at an earlier state', () => {
    const { pc } = build();
    pc.ice('checking');
    vi.advanceTimersByTime(3000);
    pc.ice('disconnected');
    vi.advanceTimersByTime(2000);
    expect(pc.restartIce).not.toHaveBeenCalled();
    vi.advanceTimersByTime(3000);
    expect(pc.restartIce).toHaveBeenCalledTimes(1);
  });

  it('a second disconnect inside the grace does not arm a second one', () => {
    const { pc, gone } = build();
    pc.ice('disconnected');
    vi.advanceTimersByTime(1000);
    pc.ice('checking');
    vi.advanceTimersByTime(1000);
    pc.ice('disconnected');
    vi.advanceTimersByTime(10_000);
    expect(pc.restartIce).toHaveBeenCalledTimes(1);
    expect(gone).not.toHaveBeenCalled();
  });

  it('a grace that ends after the state moved on does nothing', () => {
    const { pc } = build();
    pc.ice('disconnected');
    pc.ice('checking');
    vi.advanceTimersByTime(5000);
    expect(pc.restartIce).not.toHaveBeenCalled();
  });

  it('a connection state other than closed is not the end of the link', () => {
    const { pc, gone } = build();
    pc.conn('connecting');
    pc.conn('connected');
    expect(gone).not.toHaveBeenCalled();
  });
});

describe('rtcPeerConnector channels and negotiation', () => {
  beforeEach(() => {
    FakePc.made = [];
    vi.stubGlobal('RTCPeerConnection', FakePc);
  });
  afterEach(() => vi.unstubAllGlobals());

  function make(
    opt: { polite?: boolean; channels?: readonly PeerChannelSpec[] } = {},
  ) {
    const sent: unknown[] = [];
    const link = rtcPeerConnector()({
      remote: 'b',
      polite: opt.polite ?? false,
      sendSignal: (data) => void sent.push(data),
      channels: opt.channels ?? defaultPeerChannels,
    });
    const pc = FakePc.made[FakePc.made.length - 1];
    const dcs = pc.createDataChannel.mock.results.map((r) => r.value as FakeDc);
    const signal = (data: unknown) =>
      link.signal(data) as unknown as Promise<void>;
    return { link, pc, sent, dcs, signal };
  }

  const lossy = { label: 'lossy', ordered: false, maxRetransmits: 0 };

  it('the impolite side opens one channel per label with its options; the polite side opens none', () => {
    const { pc } = make({ channels: [{ label: 'main' }, lossy] });
    expect(pc.createDataChannel.mock.calls).toEqual([
      ['main', {}],
      ['lossy', { ordered: false, maxRetransmits: 0 }],
    ]);
    const polite = make({ polite: true, channels: [{ label: 'main' }, lossy] });
    expect(polite.pc.createDataChannel).not.toHaveBeenCalled();
  });

  it('delivers channel messages, opens and closes to subscribers', () => {
    const { link, dcs } = make();
    const got: string[] = [];
    const offs = [
      link.channel.onMessage((f) => got.push(`msg:${f}`)),
      link.channel.onOpen(() => got.push('open')),
      link.channel.onClose(() => got.push('close')),
    ];
    expect(offs.every((off) => typeof off === 'function')).toBe(true);
    dcs[0].readyState = 'open';
    dcs[0].onopen?.();
    dcs[0].onmessage?.({ data: 'f1' });
    dcs[0].onclose?.();
    expect(got).toEqual(['open', 'msg:f1', 'close']);
  });

  it('sends on an open channel at once; sends before open wait for it, in order', () => {
    const { link, dcs } = make();
    link.channel.send('early1');
    link.channel.send('early2');
    expect(dcs[0].send).not.toHaveBeenCalled();
    dcs[0].readyState = 'open';
    dcs[0].onopen?.();
    expect(dcs[0].send.mock.calls).toEqual([['early1'], ['early2']]);
    link.channel.send('now');
    expect(dcs[0].send).toHaveBeenLastCalledWith('now');
  });

  it('an open with nothing sent before it sends nothing', () => {
    const { dcs } = make();
    dcs[0].readyState = 'open';
    dcs[0].onopen?.();
    expect(dcs[0].send).not.toHaveBeenCalled();
  });

  it('the polite side adopts the remote channel by label', () => {
    const { link, pc } = make({ polite: true });
    const opened = vi.fn();
    link.channel.onOpen(opened);
    const dc = fakeDc(defaultPeerChannels[0].label);
    (pc.ondatachannel as (e: unknown) => void)({ channel: dc });
    dc.onopen?.();
    expect(opened).toHaveBeenCalledTimes(1);
  });

  it('a polite link closed before its channel arrived closes without throwing', () => {
    const { link } = make({ polite: true });
    expect(() => link.close()).not.toThrow();
  });

  it('signals each local ICE candidate as JSON', () => {
    const { pc, sent } = make();
    const c = { candidate: 'cand', sdpMid: '0' };
    pc.onicecandidate?.({ candidate: { toJSON: () => c } });
    expect(sent).toEqual([{ ice: c }]);
  });

  it('applies a remote ICE candidate', async () => {
    const { pc, signal } = make();
    const ice = { candidate: 'cand', sdpMid: '0' };
    await signal({ ice });
    expect(pc.addIceCandidate).toHaveBeenCalledWith(ice);
  });

  it('sends its offer when negotiation is needed', async () => {
    const { pc, sent } = make();
    await (pc.onnegotiationneeded as unknown as () => Promise<void>)();
    expect(sent).toEqual([{ description: pc.localDescription }]);
  });

  it('answers a remote offer; applies a remote answer without answering it', async () => {
    const { pc, sent, signal } = make({ polite: true });
    const offer = { type: 'offer', sdp: 'remote-offer' };
    await signal({ description: offer });
    expect(pc.setRemoteDescription).toHaveBeenCalledWith(offer);
    expect(pc.setLocalDescription).toHaveBeenCalledTimes(1);
    expect(sent).toEqual([{ description: pc.localDescription }]);
    const answer = { type: 'answer', sdp: 'remote-answer' };
    await signal({ description: answer });
    expect(pc.setRemoteDescription).toHaveBeenLastCalledWith(answer);
    expect(pc.setLocalDescription).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(1);
  });

  it('the impolite side ignores an offer that collides with its own offer in flight', async () => {
    const { pc, signal } = make();
    let finish!: () => void;
    pc.setLocalDescription.mockImplementationOnce(
      () => new Promise<undefined>((r) => (finish = () => r(undefined))),
    );
    const negotiating = (
      pc.onnegotiationneeded as unknown as () => Promise<void>
    )();
    await signal({ description: { type: 'offer', sdp: 'glare' } });
    expect(pc.setRemoteDescription).not.toHaveBeenCalled();
    finish();
    await negotiating;
  });

  it('the impolite side ignores an offer while it holds a local offer', async () => {
    const { pc, signal } = make();
    pc.signalingState = 'have-local-offer';
    await signal({ description: { type: 'offer', sdp: 'glare' } });
    expect(pc.setRemoteDescription).not.toHaveBeenCalled();
  });

  it('the impolite side applies the answer to its own offer', async () => {
    const { pc, signal } = make();
    pc.signalingState = 'have-local-offer';
    const answer = { type: 'answer', sdp: 'remote-answer' };
    await signal({ description: answer });
    expect(pc.setRemoteDescription).toHaveBeenCalledWith(answer);
  });

  it('after a finished negotiation the impolite side answers a renegotiation offer', async () => {
    const { pc, sent, signal } = make();
    await (pc.onnegotiationneeded as unknown as () => Promise<void>)();
    pc.signalingState = 'stable';
    const offer = { type: 'offer', sdp: 'restart' };
    await signal({ description: offer });
    expect(pc.setRemoteDescription).toHaveBeenCalledWith(offer);
    expect(sent).toHaveLength(2);
  });
});
