/**
 * How peers on pairwise links catch up with each other, as a small model.
 *
 * A write is a pair (origin, version), and a peer holds a set of them; what the registers make of the
 * set is proven with the register map. A link is an ordered channel between two peers. It opens late,
 * can be cut with what is under way on it, and is opened again. A send can raise, then that one frame
 * is not sent. Taking a frame in can raise, then nothing of it is taken. A peer can leave for good.
 * A write can also be lost on one link with nobody told, as when a peer of the version before failed to
 * send it: that shows only at the next write of the same peer, so then each peer writes once more at the end.
 *
 * The laws, once every link between the peers that are left is open and nothing raises any more:
 * - they all hold the same writes,
 * - no peer ever lost a write it held,
 * - at every step a peer's claim is true: it holds every version up to the number it says.
 *
 * Not modelled: values and merges, the relay and its membership, a channel that drops or reorders
 * frames, two page loads under one origin.
 */

import {
  createEnvironmentInjector,
  EnvironmentInjector,
  type WritableSignal,
} from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { createRelay } from '@mmstack/mesh-protocol';
import { store } from '@mmstack/primitives/core';
import type { DataChannelLike, PeerConnector } from './peer-links';
import { directTransport } from './transport';
import { webRtcMesh, type WebRtcMeshRef } from './webrtc-mesh';

type Claim = Record<string, number>;
type Env = { readonly o: string; readonly v: number };
type Msg =
  | { t: 'env'; env: Env }
  | { t: 'hello'; claim: Claim }
  | { t: 'state'; writes: readonly string[]; claim: Claim }
  | { t: 'uptodate' };

/** Each rule can be left out, to show that the laws need it. */
type Rule =
  | 'join' // a state is joined, not put in place of what is held
  | 'takesAny' // a state is taken also when this peer holds a write it lacks
  | 'prefix' // a claim stops at the first missing version
  | 'above' // a peer with a hole sends the last write above it after its state
  | 'gapAsks' // a hole that shows is asked about
  | 'firstGap' // a first write of an origin above version 1 is a hole too
  | 'mends' // a send that raised is made good later
  | 'raiseAsks' // a peer that could not take a frame in asks again later
  | 'behindAsks' // a hello that claims more than this peer holds is answered with a question
  | 'closeTells'; // when a link closes, the peers left tell each other what they hold

const key = (o: string, v: number) => `${o}${v}`;

class Peer {
  readonly held = new Set<string>();
  readonly top = new Map<string, number>();
  readonly holes = new Map<string, { held: number; from: number; last: Env }>();
  readonly inbox = new Map<Peer, Msg[]>();
  readonly asked = new Set<Peer>();
  readonly owed = new Set<Peer>();
  readonly owedHello = new Set<Peer>();
  failing = 0;
  losing = false;
  hasLost = false;
  raising = false;
  readonly id: string;
  readonly without?: Rule;
  constructor(id: string, without?: Rule) {
    this.id = id;
    this.without = without;
  }

  has(rule: Rule): boolean {
    return this.without !== rule;
  }
  claim(): Claim {
    const c = Object.fromEntries(this.top);
    if (this.has('prefix')) for (const [o, h] of this.holes) c[o] = h.held;
    return c;
  }
  holdsBeyond(c: Claim): boolean {
    return [...this.top].some(([o, v]) => v > (c[o] ?? 0));
  }
  isBehind(c: Claim): boolean {
    const mine = this.claim();
    return Object.entries(c).some(([o, v]) => v > (mine[o] ?? 0));
  }
  send(to: Peer, ...msgs: Msg[]): void {
    for (const msg of msgs) {
      if (this.losing && msg.t === 'env' && msg.env.o === this.id) {
        this.losing = false;
        this.hasLost = true;
        continue;
      }
      if (this.failing > 0) {
        this.failing--;
        if (this.has('mends')) this.owed.add(to);
        return;
      }
      to.inbox.get(this)?.push(msg);
    }
  }
  write(): void {
    const env = { o: this.id, v: (this.top.get(this.id) ?? 0) + 1 };
    this.held.add(key(env.o, env.v));
    this.top.set(env.o, env.v);
    for (const p of this.inbox.keys()) this.send(p, { t: 'env', env });
  }
  /** Whatever `to` holds now is in the answer that is still to come. */
  ask(to: Peer): void {
    if (!this.asked.has(to)) this.hello(to);
  }
  hello(to: Peer): void {
    this.asked.add(to);
    this.send(to, { t: 'hello', claim: this.claim() });
  }
  state(to: Peer): void {
    this.send(
      to,
      { t: 'state', writes: [...this.held], claim: this.claim() },
      ...(this.has('above')
        ? [...this.holes.values()].map((h): Msg => ({ t: 'env', env: h.last }))
        : []),
    );
  }
  closed(to: Peer): void {
    this.asked.delete(to);
    this.owed.delete(to);
    this.owedHello.delete(to);
    if (!this.has('closeTells')) return;
    for (const p of this.inbox.keys()) {
      this.hello(p);
      // a claim does not say what is held above a hole
      if (this.holes.size) this.state(p);
    }
  }
  mend(): void {
    for (const p of [...this.owedHello]) {
      this.owedHello.delete(p);
      this.hello(p);
    }
    for (const p of [...this.owed]) {
      this.owed.delete(p);
      this.hello(p);
      this.state(p);
    }
  }
  raises(from: Peer): boolean {
    if (!this.raising) return false;
    this.raising = false;
    if (this.has('raiseAsks')) this.owedHello.add(from);
    return true;
  }
  deliver(from: Peer): void {
    const msg = this.inbox.get(from)?.shift();
    if (!msg) return;
    switch (msg.t) {
      case 'env': {
        const { o, v } = msg.env;
        const top = this.top.get(o);
        if (o === this.id || (top ?? 0) >= v || this.raises(from)) return;
        const isHole = v > (top ?? 0) + 1;
        if (isHole && (top !== undefined || this.has('firstGap')))
          this.holes.set(o, {
            held: this.holes.get(o)?.held ?? top ?? 0,
            from: v,
            last: msg.env,
          });
        else {
          const hole = this.holes.get(o);
          if (hole) hole.last = msg.env;
        }
        this.top.set(o, v);
        this.held.add(key(o, v));
        if (!isHole || !this.holes.has(o) || !this.has('gapAsks')) return;
        // one passed on came right after all that peer holds: the others are asked, also one whose
        // answer is still to come, for it can have been given before this write
        if (o === from.id) this.ask(from);
        else for (const p of this.inbox.keys()) if (p !== from) this.hello(p);
        return;
      }
      case 'hello':
        if (this.holdsBeyond(msg.claim)) this.state(from);
        else this.send(from, { t: 'uptodate' });
        if (this.has('behindAsks') && this.isBehind(msg.claim)) this.ask(from);
        return;
      case 'uptodate':
        this.asked.delete(from);
        return;
      case 'state':
        this.asked.delete(from);
        if (!this.has('takesAny') && this.holdsBeyond(msg.claim)) return;
        if (this.raises(from)) return;
        if (!this.has('join'))
          for (const k of [...this.held])
            if (!k.startsWith(this.id)) this.held.delete(k);
        for (const k of msg.writes) this.held.add(k);
        for (const [o, v] of Object.entries(msg.claim))
          this.top.set(o, Math.max(this.top.get(o) ?? 0, v));
        for (const [o, h] of [...this.holes]) {
          h.held = Math.max(h.held, msg.claim[o] ?? 0);
          if (h.held >= h.from - 1) this.holes.delete(o);
        }
        return;
    }
  }
}

class World {
  peers: Peer[];
  readonly ever = new Map<Peer, Set<string>>();
  constructor(without?: Rule) {
    this.peers = [...IDS].map((id) => new Peer(id, without));
  }
  link(a: Peer, b: Peer): void {
    if (a === b || a.inbox.has(b)) return;
    a.inbox.set(b, []);
    b.inbox.set(a, []);
    a.hello(b);
    b.hello(a);
  }
  cut(a: Peer, b: Peer): void {
    if (!a.inbox.has(b)) return;
    a.inbox.delete(b);
    b.inbox.delete(a);
    a.closed(b);
    b.closed(a);
  }
  leave(p: Peer): void {
    this.peers = this.peers.filter((q) => q !== p);
    for (const q of [...p.inbox.keys()]) {
      q.inbox.delete(p);
      q.closed(p);
    }
    p.inbox.clear();
  }
  fault(): string | null {
    for (const p of this.peers) {
      let ever = this.ever.get(p);
      if (!ever) this.ever.set(p, (ever = new Set()));
      for (const k of ever) if (!p.held.has(k)) return `${p.id} lost ${k}`;
      for (const k of p.held) ever.add(k);
      for (const [o, n] of Object.entries(p.claim()))
        for (let v = 1; v <= n; v++)
          if (!p.held.has(key(o, v)))
            return `${p.id} says it holds ${o} up to ${n}, but ${key(o, v)} is missing`;
    }
    return null;
  }
  settle(): string | null {
    for (const p of this.peers) {
      p.failing = 0;
      p.losing = false;
      p.raising = false;
    }
    for (const a of this.peers) for (const b of this.peers) this.link(a, b);
    if (this.peers.some((p) => p.hasLost))
      for (const p of this.peers) p.write();
    for (let round = 0; round < 60; round++) {
      let moved = false;
      for (const p of this.peers) {
        for (const from of [...p.inbox.keys()])
          while (p.inbox.get(from)?.length) {
            moved = true;
            p.deliver(from);
            const fault = this.fault();
            if (fault) return fault;
          }
        if (p.owed.size || p.owedHello.size) {
          moved = true;
          p.mend();
        }
      }
      if (moved) continue;
      const all = this.peers.map((p) => [...p.held].sort().join());
      return all.every((h) => h === all[0])
        ? null
        : `apart: ${this.peers.map((p, i) => `${p.id}{${all[i]}}`).join(' ')}`;
    }
    return 'never quiet';
  }
}

const IDS = 'abcd';

type Step = {
  readonly t:
    | 'link'
    | 'cut'
    | 'leave'
    | 'write'
    | 'deliver'
    | 'mend'
    | 'fail'
    | 'lose'
    | 'raise';
  readonly at: number;
  readonly to: number;
};

function random(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let x = Math.imul(s ^ (s >>> 15), 1 | s);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

const KINDS: readonly Step['t'][] = [
  'link',
  'link',
  'write',
  'write',
  'deliver',
  'deliver',
  'deliver',
  'deliver',
  'cut',
  'mend',
  'fail',
  'lose',
  'raise',
];

function walk(seed: number): Step[] {
  const next = random(seed);
  const pick = (n: number) => Math.floor(next() * n);
  return Array.from({ length: 34 }, () => ({
    t: next() < 0.03 ? 'leave' : KINDS[pick(KINDS.length)],
    at: pick(IDS.length),
    to: pick(IDS.length),
  }));
}

function applyStep(w: World, { t, at, to }: Step): void {
  const p = w.peers.find(({ id }) => id === IDS[at]);
  const q = w.peers.find(({ id }) => id === IDS[to]);
  if (!p) return;
  switch (t) {
    case 'link':
      return q && w.link(p, q);
    case 'cut':
      return q && w.cut(p, q);
    case 'deliver':
      return q && p.deliver(q);
    case 'leave':
      return w.leave(p);
    case 'write':
      return p.write();
    case 'mend':
      return p.mend();
    case 'fail':
      p.failing = 1;
      return;
    case 'lose':
      p.losing = true;
      return;
    case 'raise':
      p.raising = true;
  }
}

function runModel(steps: readonly Step[], without?: Rule): string | null {
  const w = new World(without);
  for (const s of steps) {
    applyStep(w, s);
    const fault = w.fault();
    if (fault) return fault;
  }
  return w.settle();
}

const WALKS = 20_000;

describe('peers on pairwise links: the model', () => {
  it('every walk ends with all peers the same, nothing lost, and every claim true', () => {
    for (let seed = 1; seed <= WALKS; seed++)
      expect(runModel(walk(seed)), `seed ${seed}`).toBeNull();
  }, 60_000);

  // each with the first walk that shows it: look for new ones when `walk` changes
  const rules: readonly (readonly [Rule, number])[] = [
    ['join', 1],
    ['takesAny', 1],
    ['prefix', 5],
    ['gapAsks', 7],
    ['firstGap', 5],
    ['mends', 1],
    ['raiseAsks', 1625],
    ['behindAsks', 18006],
    ['closeTells', 18006],
  ];
  it.each(rules)('the laws need the rule %s', (rule, seed) => {
    expect(runModel(walk(seed))).toBeNull();
    expect(runModel(walk(seed), rule)).not.toBeNull();
  });

  // too rare for the walks: the writer leaves, then the only other that has what it wrote
  it('the laws need the rule above', () => {
    const [a, b, c, d] = [0, 1, 2, 3];
    const steps: Step[] = [
      { t: 'link', at: a, to: b },
      { t: 'deliver', at: a, to: b },
      { t: 'deliver', at: a, to: b },
      { t: 'deliver', at: b, to: a },
      { t: 'deliver', at: b, to: a },
      { t: 'lose', at: a, to: a },
      { t: 'write', at: a, to: a },
      { t: 'write', at: a, to: a },
      { t: 'deliver', at: b, to: a },
      { t: 'leave', at: a, to: a },
      { t: 'link', at: b, to: c },
      { t: 'deliver', at: b, to: c },
      { t: 'deliver', at: c, to: b },
      { t: 'deliver', at: c, to: b },
      { t: 'deliver', at: c, to: b },
      { t: 'leave', at: b, to: b },
      { t: 'link', at: c, to: d },
    ];
    expect(runModel(steps)).toBeNull();
    expect(runModel(steps, 'above')).toContain('apart: c{a2} d{}');
  });
});

// The same laws on the real `webRtcMesh`: links opened, cut and delivered by hand.

type Doc = {
  a?: number;
  box: { x?: number; y?: number };
  list: number[];
  own: Record<string, number>;
};
const initial = (): Doc => ({
  a: 0,
  box: { x: 0, y: 0 },
  list: [0, 0],
  own: {},
});

const edits: readonly ((d: Doc, n: number) => Doc)[] = [
  (d, n) => ({ ...d, a: n }),
  ({ a: _a, ...d }) => d,
  (d, n) => ({ ...d, box: { ...d.box, x: n } }),
  (d, n) => ({ ...d, box: { y: n } }),
  (d, n) => ({ ...d, box: { ...d.box, y: n } }),
  (d, n) => ({ ...d, list: [n, ...d.list.slice(1)] }),
  (d, n) => ({ ...d, list: [...d.list, n].slice(-3) }),
];

/** One end of a link: frames for it wait in `inbound` until the walk delivers them. */
type End = {
  readonly inbound: string[];
  isOpen: boolean;
  isDead: boolean;
  readonly take: Set<(f: string) => void>;
  readonly opened: Set<() => void>;
  readonly gone: Set<() => void>;
};

function handHub() {
  const ends = new Map<string, End>();
  const failing = new Map<string, number>();
  const cut = (x: string, y: string): void => {
    const both = [ends.get(x + y), ends.get(y + x)];
    for (const e of both)
      if (e) {
        e.isDead = true;
        e.inbound.length = 0;
      }
    for (const e of both) if (e) for (const cb of [...e.gone]) cb();
  };
  const connectorFor =
    (local: string): PeerConnector =>
    ({ remote }) => {
      const end: End = {
        inbound: [],
        isOpen: false,
        isDead: false,
        take: new Set(),
        opened: new Set(),
        gone: new Set(),
      };
      ends.set(local + remote, end);
      const channel: DataChannelLike = {
        send: (frame) => {
          const left = failing.get(local) ?? 0;
          if (left > 0) {
            failing.set(local, left - 1);
            throw new Error('send failed');
          }
          const other = ends.get(remote + local);
          if (end.isOpen && !end.isDead && other?.isOpen)
            other.inbound.push(frame);
        },
        onMessage: (cb) => (end.take.add(cb), () => end.take.delete(cb)),
        onOpen: (cb) => (end.opened.add(cb), () => end.opened.delete(cb)),
        onClose: (cb) => (end.gone.add(cb), () => end.gone.delete(cb)),
        close: () => undefined,
      };
      return {
        channel,
        signal: () => undefined,
        close: () => {
          if (end.isDead) return;
          end.isDead = true;
          const other = ends.get(remote + local);
          if (!end.isOpen || !other?.isOpen || other.isDead) return;
          other.isDead = true;
          for (const cb of [...other.gone]) cb();
        },
      };
    };
  return {
    connectorFor,
    failing,
    cut,
    open: (x: string, y: string): void => {
      const both = [ends.get(x + y), ends.get(y + x)];
      if (both.some((e) => !e || e.isDead || e.isOpen)) return;
      for (const e of both) if (e) e.isOpen = true;
      for (const e of both) for (const cb of [...(e?.opened ?? [])]) cb();
    },
    deliver: (to: string, from: string): boolean => {
      const end = ends.get(to + from);
      const frame = end?.isDead ? undefined : end?.inbound.shift();
      if (!end || frame === undefined) return false;
      for (const cb of [...end.take]) cb(frame);
      return true;
    },
  };
}

function realWalk(seed: number): void {
  const next = random(seed);
  const pick = (n: number) => Math.floor(next() * n);
  const relay = createRelay();
  const hub = handHub();
  const last: Record<string, number> = {};
  let peers = [...IDS].map((id) => {
    const injector = createEnvironmentInjector(
      [],
      TestBed.inject(EnvironmentInjector),
    );
    const s = store(initial(), {
      injector,
    }) as unknown as WritableSignal<Doc>;
    const mesh: WebRtcMeshRef = webRtcMesh(s, {
      room: 'walk',
      writer: id,
      origin: id,
      injector,
      signaling: directTransport(relay, { writer: id }),
      connector: hub.connectorFor(id),
    });
    return { id, s, mesh, injector };
  });

  for (let i = 1; i <= 50; i++) {
    const p = peers[pick(peers.length)];
    const q = peers[pick(peers.length)];
    const kind = next();
    if (kind < 0.16) hub.open(p.id, q.id);
    else if (kind < 0.38) {
      p.s.update((d) => {
        const e = edits[pick(edits.length)](d, i);
        return { ...e, own: { ...e.own, [p.id]: i } };
      });
      last[p.id] = i;
      if (next() < 0.8) TestBed.tick();
    } else if (kind < 0.74) hub.deliver(p.id, q.id);
    else if (kind < 0.8) hub.cut(p.id, q.id);
    else if (kind < 0.9) vi.advanceTimersByTime(pick(3000));
    else if (kind < 0.98) hub.failing.set(p.id, 1 + pick(3));
    else if (peers.length > 2) {
      p.mesh.close();
      p.injector.destroy();
      peers = peers.filter((o) => o !== p);
      delete last[p.id];
    }
  }

  hub.failing.clear();
  let quiet = 0;
  for (let round = 0; quiet < 3; round++) {
    if (round > 300) throw new Error(`seed ${seed}: never quiet`);
    TestBed.tick();
    let moved = false;
    for (const p of peers)
      for (const q of peers) {
        if (p === q) continue;
        hub.open(p.id, q.id);
        while (hub.deliver(p.id, q.id)) moved = true;
      }
    if (!moved) vi.advanceTimersByTime(10_000);
    quiet = moved ? 0 : quiet + 1;
  }

  for (const p of peers) {
    expect(p.mesh.peers().length, `seed ${seed}`).toBe(peers.length - 1);
    expect(p.s(), `seed ${seed}: ${p.id}`).toEqual(peers[0].s());
    expect(p.s().own, `seed ${seed}: ${p.id}`).toMatchObject(last);
  }
  for (const p of peers) {
    p.mesh.close();
    p.injector.destroy();
  }
}

const REAL_WALKS = 400;
const realTimeout = setTimeout;

describe('peers on pairwise links: the real webRtcMesh', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(1_700_000_000_000);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('every walk ends with all peers the same and no write of theirs gone', async () => {
    for (let seed = 1; seed <= REAL_WALKS; seed++) {
      realWalk(seed);
      // Angular counts what is told in one turn of the event loop, and gives up on too much
      await new Promise((r) => realTimeout(r));
    }
  }, 60_000);
});
