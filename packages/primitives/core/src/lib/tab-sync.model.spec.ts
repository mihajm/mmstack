/**
 * How tabs on one bus catch up with each other, as a small model, and then the same walks on the
 * real `tabSync`.
 *
 * A write is a pair (origin, version). A tab holds a set of them; what the registers make of the set
 * is the register map's own business and is proven there. A post reaches every other open tab or, when
 * it raises, none. Messages are taken one at a time, in the order they were posted, each tab at its own
 * pace, so an answer can come after the window of the tab that asked. Taking a message in can raise too,
and a tab can close: then only what another tab holds is left.
 *
 * The laws, once nothing raises any more and every message and timer has run:
 * - every open tab holds the same writes,
 * - no tab ever lost a write it held,
 * - at every step a tab's claim is true: it holds every version up to the number it says.
 *
 * Not modelled: values and merges, another protocol version, a bus that drops a message unseen.
 */

import {
  createEnvironmentInjector,
  EnvironmentInjector,
  type WritableSignal,
} from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { store } from './store';
import { opSync, type OpEnvelope } from './store/op-sync';
import { tabSync, type TabSyncBus } from './tab-sync';

type Claim = Record<string, number>;
type Env = { readonly o: string; readonly v: number };
type Msg =
  | { t: 'env'; env: Env }
  | { t: 'hello'; from: string; claim: Claim }
  | { t: 'state'; to: string; writes: readonly string[]; claim: Claim }
  | { t: 'uptodate'; to: string };

/** Each rule can be left out, to show that the laws need it. */
type Rule =
  | 'join' // a state is joined, not put in place of what is held
  | 'prefix' // a claim stops at the first missing version
  | 'above' // a tab with a hole sends the last write above it after its state
  | 'gapAsks' // a hole that shows is asked about
  | 'firstGap' // a first write of an origin above version 1 is a hole too
  | 'lateAnswer' // an answer after the window is taken
  | 'moreAnswers' // an answer that says less than this tab holds does not silence it
  | 'askedWhileJoining' // a hello heard while joining is answered once live
  | 'keepsUnsent' // a post that raised is tried again
  | 'asksAgain' // a hole that shows while an answer is awaited is asked about after it
  | 'raiseAsks' // a tab that could not take a message in asks again later
  | 'behindAsks'; // a tab that hears of a state with more than it holds asks for it

const key = (o: string, v: number) => `${o}${v}`;

const above = (a: Claim, b: Claim): Claim => {
  const out = { ...a };
  for (const [o, v] of Object.entries(b)) out[o] = Math.max(out[o] ?? 0, v);
  return out;
};

class Tab {
  readonly held = new Set<string>();
  readonly top = new Map<string, number>();
  readonly holes = new Map<string, { held: number; from: number; last: Env }>();
  readonly inbox: Msg[] = [];
  readonly answers = new Map<string, Claim>();
  readonly waiting = new Map<string, Claim>();
  readonly owed = new Map<string, Claim>();
  buffer: Env[] = [];
  heard: Claim = {};
  live = false;
  asking = false;
  again = false;
  helloOwed = false;
  unsent: Env | undefined;
  failing = 0;
  raising = false;

  readonly id: string;
  readonly world: World;
  constructor(id: string, world: World) {
    this.id = id;
    this.world = world;
  }

  has(rule: Rule): boolean {
    return this.world.without !== rule;
  }
  post(msg: Msg): boolean {
    if (this.failing > 0) {
      this.failing--;
      return false;
    }
    for (const t of this.world.tabs) if (t !== this) t.inbox.push(msg);
    return true;
  }
  claim(): Claim {
    const c = Object.fromEntries(this.top);
    if (this.has('prefix')) for (const [o, h] of this.holes) c[o] = h.held;
    return c;
  }
  holdsBeyond(c: Claim): boolean {
    return [...this.top].some(([o, v]) => v > (c[o] ?? 0));
  }
  isBehind(): boolean {
    const mine = this.claim();
    return (
      this.has('behindAsks') &&
      Object.entries(this.heard).some(([o, v]) => v > (mine[o] ?? 0))
    );
  }
  write(): void {
    const env = { o: this.id, v: (this.top.get(this.id) ?? 0) + 1 };
    this.held.add(key(env.o, env.v));
    this.top.set(env.o, env.v);
    this.send(env);
  }
  send(env: Env): void {
    this.unsent = this.post({ t: 'env', env })
      ? undefined
      : this.has('keepsUnsent')
        ? env
        : undefined;
  }
  ask(): void {
    if (this.asking) {
      if (this.has('asksAgain')) this.again = true;
      return;
    }
    this.asking = true;
    this.hello();
  }
  hello(): void {
    const sent = this.post({ t: 'hello', from: this.id, claim: this.claim() });
    this.helloOwed = !sent && this.has('keepsUnsent');
    if (sent) this.asking = true;
  }
  askIfNeeded(): void {
    const isNeeded = this.again || this.isBehind();
    this.again = false;
    this.heard = {};
    if (isNeeded) this.ask();
  }
  goLive(): void {
    if (this.live) return;
    this.live = true;
    for (const env of this.buffer.splice(0)) this.take(env);
  }
  raises(): boolean {
    if (!this.raising) return false;
    this.raising = false;
    if (this.has('raiseAsks')) this.helloOwed = true;
    return true;
  }
  take({ o, v }: Env): void {
    const top = this.top.get(o);
    if (o === this.id || (top ?? 0) >= v || this.raises()) return;
    const isHole = v > (top ?? 0) + 1;
    if (isHole && (top !== undefined || this.has('firstGap')))
      this.holes.set(o, {
        held: this.holes.get(o)?.held ?? top ?? 0,
        from: v,
        last: { o, v },
      });
    else {
      const hole = this.holes.get(o);
      if (hole) hole.last = { o, v };
    }
    this.top.set(o, v);
    this.held.add(key(o, v));
    if (isHole && this.has('gapAsks') && this.holes.has(o)) this.ask();
  }
  join(writes: readonly string[], claim: Claim): void {
    if (this.raises()) return;
    if (!this.has('join')) {
      for (const k of [...this.held])
        if (!k.startsWith(this.id)) this.held.delete(k);
    }
    for (const k of writes) this.held.add(k);
    for (const [o, v] of Object.entries(claim))
      this.top.set(o, Math.max(this.top.get(o) ?? 0, v));
    for (const [o, h] of [...this.holes]) {
      h.held = Math.max(h.held, claim[o] ?? 0);
      if (h.held >= h.from - 1) this.holes.delete(o);
    }
  }
  answer(to: string, claim: Claim): void {
    const msgs: Msg[] = this.holdsBeyond(claim)
      ? [
          { t: 'state', to, writes: [...this.held], claim: this.claim() },
          ...(this.has('above')
            ? [...this.holes.values()].map((h): Msg => ({
                t: 'env',
                env: h.last,
              }))
            : []),
        ]
      : [{ t: 'uptodate', to }];
    if (!msgs.every((m) => this.post(m)) && this.has('keepsUnsent'))
      this.owed.set(to, claim);
  }
  heardAnswer(to: string, claim: Claim): void {
    for (const pending of [this.answers, this.owed, this.waiting]) {
      const asked = pending.get(to);
      if (!asked) continue;
      const now = above(asked, claim);
      // while joining, what came in is not held yet: whether to answer is judged once live
      const isJudged = pending !== this.waiting;
      if (!isJudged || (this.has('moreAnswers') && this.holdsBeyond(now)))
        pending.set(to, now);
      else pending.delete(to);
    }
  }
  deliver(): void {
    const msg = this.inbox.shift();
    if (!msg) return;
    switch (msg.t) {
      case 'env':
        if (this.live) this.take(msg.env);
        else this.buffer.push(msg.env);
        return;
      case 'hello':
        if (this.live) this.answers.set(msg.from, msg.claim);
        else if (this.has('askedWhileJoining'))
          this.waiting.set(msg.from, msg.claim);
        return;
      case 'state':
      case 'uptodate':
        if (msg.to !== this.id) {
          this.heardAnswer(msg.to, msg.t === 'state' ? msg.claim : {});
          if (msg.t !== 'state') return;
          this.heard = above(this.heard, msg.claim);
          if (!this.asking) this.askIfNeeded();
          return;
        }
        if (this.live && !this.has('lateAnswer')) return;
        if (msg.t === 'state') this.join(msg.writes, msg.claim);
        this.goLive();
        // whoever answered this tab answers the others with the same
        this.answerWaiting(msg.t === 'state' ? msg.claim : {});
        this.asking = false;
        this.askIfNeeded();
        return;
    }
  }
  answerWaiting(theyWillHear: Claim): void {
    for (const [to, claim] of this.waiting) this.answers.set(to, claim);
    const tos = [...this.waiting.keys()];
    this.waiting.clear();
    for (const to of tos) this.heardAnswer(to, theyWillHear);
  }
  windowEnds(): void {
    if (!this.asking) return;
    this.goLive();
    this.answerWaiting({});
    this.asking = false;
    this.askIfNeeded();
  }
  answerDue(): void {
    const next = [...this.answers][0];
    if (!next) return;
    this.answers.delete(next[0]);
    this.answer(...next);
  }
  get owes(): boolean {
    return this.helloOwed || !!this.unsent || this.owed.size > 0;
  }
  retry(): void {
    if (this.helloOwed) this.hello();
    if (this.unsent) this.send(this.unsent);
    for (const [to, claim] of [...this.owed]) {
      this.owed.delete(to);
      this.answer(to, claim);
    }
  }
  close(): void {
    if (this.unsent) this.send(this.unsent);
    this.world.tabs.splice(this.world.tabs.indexOf(this), 1);
  }
}

class World {
  readonly tabs: Tab[] = [];
  readonly everHeld = new Map<Tab, Set<string>>();
  opened = 0;
  readonly without?: Rule;
  constructor(without?: Rule) {
    this.without = without;
  }

  open(): void {
    const t = new Tab('abcd'[this.opened++], this);
    this.tabs.push(t);
    this.everHeld.set(t, new Set());
    t.ask();
  }
  fault(): string | null {
    for (const t of this.tabs) {
      const ever = this.everHeld.get(t) as Set<string>;
      for (const k of ever) if (!t.held.has(k)) return `${t.id} lost ${k}`;
      for (const k of t.held) ever.add(k);
      for (const [o, n] of Object.entries(t.claim()))
        for (let v = 1; v <= n; v++)
          if (!t.held.has(key(o, v)))
            return `${t.id} says it holds ${o} up to ${n}, but ${key(o, v)} is missing`;
    }
    return null;
  }
  settle(): string | null {
    for (const t of this.tabs) {
      t.failing = 0;
      t.raising = false;
    }
    for (let round = 0; round < 60; round++) {
      let moved = false;
      for (const t of this.tabs) {
        while (t.inbox.length) {
          moved = true;
          t.deliver();
          const fault = this.fault();
          if (fault) return fault;
        }
        if (t.answers.size) {
          moved = true;
          t.answerDue();
        }
        if (t.owes) {
          moved = true;
          t.retry();
        }
      }
      if (moved) continue;
      for (const t of this.tabs)
        if (t.asking) {
          moved = true;
          t.windowEnds();
        }
      if (moved) continue;
      const [first, ...rest] = this.tabs.map((t) => [...t.held].sort().join());
      return rest.every((r) => r === first)
        ? null
        : `apart: ${this.tabs.map((t) => `${t.id}{${[...t.held].sort().join()}}`).join(' ')}`;
    }
    return 'never quiet';
  }
}

type Step =
  | { t: 'open' }
  | {
      t:
        | 'write'
        | 'deliver'
        | 'window'
        | 'answer'
        | 'retry'
        | 'fail'
        | 'raise'
        | 'close';
      at: number;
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

const KINDS = [
  'write',
  'write',
  'deliver',
  'deliver',
  'deliver',
  'window',
  'answer',
  'retry',
  'fail',
  'raise',
] as const;

function walk(seed: number): Step[] {
  const next = random(seed);
  const steps: Step[] = [{ t: 'open' }];
  let tabs = 1;
  for (let i = 0; i < 30; i++) {
    if (tabs < 4 && next() < 0.2) {
      tabs++;
      steps.push({ t: 'open' });
    } else if (next() < 0.06)
      steps.push({ t: 'close', at: Math.floor(next() * tabs) });
    else
      steps.push({
        t: KINDS[Math.floor(next() * KINDS.length)],
        at: Math.floor(next() * tabs),
      });
  }
  while (tabs++ < 4) steps.push({ t: 'open' });
  return steps;
}

function applyStep(w: World, s: Step): void {
  if (s.t === 'open') return w.open();
  const t = w.tabs.find(({ id }) => id === 'abcd'[s.at]);
  if (!t) return;
  switch (s.t) {
    case 'write':
      return t.write();
    case 'deliver':
      return t.deliver();
    case 'window':
      return t.windowEnds();
    case 'answer':
      return t.answerDue();
    case 'retry':
      return t.retry();
    case 'close':
      return t.close();
    case 'raise':
      t.raising = true;
      return;
    case 'fail':
      t.failing = 1;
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

describe('tabs on one bus: the model', () => {
  it('every walk ends with all tabs the same, nothing lost, and every claim true', () => {
    for (let seed = 1; seed <= WALKS; seed++)
      expect(runModel(walk(seed)), `seed ${seed}`).toBeNull();
  }, 60_000);

  // each with the first walk that shows it: look for new ones when `walk` changes
  const rules: readonly (readonly [Rule, number])[] = [
    ['join', 18],
    ['prefix', 1],
    ['gapAsks', 155],
    ['firstGap', 1],
    ['lateAnswer', 1],
    ['moreAnswers', 1],
    ['askedWhileJoining', 1],
    ['keepsUnsent', 23],
    ['asksAgain', 479],
    ['raiseAsks', 708],
    ['behindAsks', 3049],
  ];
  // too rare for the walks: the one that failed to send leaves, then the only other that has the rest
  it('the laws need the rule above', () => {
    const at = (tab: number, ...kinds: Exclude<Step['t'], 'open'>[]): Step[] =>
      kinds.map((t) => ({ t, at: tab }));
    const steps: Step[] = [
      { t: 'open' },
      ...at(0, 'window'),
      { t: 'open' },
      ...at(0, 'deliver', 'answer'),
      ...at(1, 'deliver'),
      ...at(0, 'fail', 'write', 'write'),
      ...at(1, 'deliver'),
      ...at(0, 'close'),
      { t: 'open' },
      ...at(1, 'deliver', 'answer'),
      ...at(2, 'deliver', 'deliver', 'deliver'),
      ...at(1, 'close'),
      { t: 'open' },
    ];
    expect(runModel(steps)).toBeNull();
    expect(runModel(steps, 'above')).toBe('apart: c{a2} d{}');
  });

  it.each(rules)('the laws need the rule %s', (rule, seed) => {
    expect(runModel(walk(seed))).toBeNull();
    expect(runModel(walk(seed), rule)).not.toBeNull();
  });
});

// The same laws on the real `tabSync`: a bus delivered by hand, and the clock moved by the walk.

type Doc = {
  a?: number;
  b?: number;
  box: { x?: number; y?: number };
  list: number[];
};
const initial = (): Doc => ({ a: 0, b: 0, box: { x: 0, y: 0 }, list: [0, 0] });

type RealTab = {
  readonly s: WritableSignal<Doc>;
  readonly inbox: unknown[];
  readonly take: (msg: unknown) => void;
  readonly injector: EnvironmentInjector;
  failing: number;
};

const edits: readonly ((d: Doc, n: number) => Doc)[] = [
  (d, n) => ({ ...d, a: n }),
  (d, n) => ({ ...d, b: n }),
  ({ a: _a, ...d }) => d,
  (d, n) => ({ ...d, box: { ...d.box, x: n } }),
  (d, n) => ({ ...d, box: { y: n } }),
  (d, n) => ({ ...d, box: { ...d.box, y: n } }),
  (d, n) => ({ ...d, list: [n, ...d.list.slice(1)] }),
  (d, n) => ({ ...d, list: [...d.list, n].slice(-3) }),
];

function realWalk(seed: number): void {
  const next = random(seed);
  const pick = (n: number) => Math.floor(next() * n);
  const tabs: RealTab[] = [];
  const written = new Map<string, OpEnvelope>();
  let opened = 0;
  let closed = 0;

  const open = (): void => {
    opened++;
    const injector = createEnvironmentInjector(
      [],
      TestBed.inject(EnvironmentInjector),
    );
    const inbox: unknown[] = [];
    let take: (msg: unknown) => void = () => undefined;
    const tab = { inbox, injector, failing: 0 } as unknown as {
      -readonly [K in keyof RealTab]: RealTab[K];
    };
    const bus: TabSyncBus = {
      subscribe: (_id, cb) => {
        take = cb as (msg: unknown) => void;
        return {
          unsub: () => (take = () => undefined),
          post: (value) => {
            const msg = structuredClone(value) as {
              t: string;
              env?: OpEnvelope;
            };
            if (msg.env)
              written.set(`${msg.env.origin} ${msg.env.version}`, msg.env);
            if (tab.failing > 0) {
              tab.failing--;
              throw new Error('the bus is down');
            }
            for (const t of tabs) if (t !== tab) t.inbox.push(msg);
          },
        };
      },
    };
    tab.take = (msg) => take(msg);
    tabs.push(tab);
    tab.s = tabSync(
      store(initial(), { injector }) as unknown as WritableSignal<Doc>,
      { id: 'walk', bus, injector },
    );
  };
  const deliver = (t: RealTab): void => {
    const msg = t.inbox.shift();
    if (msg !== undefined) t.take(msg);
  };

  open();
  for (let i = 0; i < 36; i++) {
    const t = tabs[pick(tabs.length)];
    const kind = next();
    if (opened < 4 && kind < 0.12) open();
    else if (kind < 0.36) {
      t.s.update((d) => edits[pick(edits.length)](d, i + 1));
      if (next() < 0.8) TestBed.tick();
    } else if (kind < 0.72) deliver(t);
    else if (kind < 0.88) vi.advanceTimersByTime(pick(200));
    else if (kind < 0.97) t.failing = 1 + pick(2);
    else if (tabs.length > 1) {
      closed++;
      t.injector.destroy();
      tabs.splice(tabs.indexOf(t), 1);
    }
  }
  while (opened < 4) open();

  for (const t of tabs) t.failing = 0;
  let quiet = 0;
  for (let round = 0; quiet < 3; round++) {
    if (round > 200) throw new Error('never quiet');
    TestBed.tick();
    let moved = false;
    for (const t of tabs)
      while (t.inbox.length) {
        moved = true;
        deliver(t);
      }
    vi.advanceTimersByTime(moved ? 30 : 40_000);
    quiet = moved || tabs.some((t) => t.inbox.length) ? 0 : quiet + 1;
  }

  const [first, ...rest] = tabs.map((t) => t.s());
  for (const other of rest) expect(other, `seed ${seed}`).toEqual(first);
  if (!closed) {
    const injector = TestBed.inject(EnvironmentInjector);
    const reference = store(initial(), { injector });
    const all = opSync(reference as unknown as WritableSignal<Doc>, {
      writer: 'reference',
      injector,
    });
    for (const env of [...written.values()].sort(
      (a, b) => a.version - b.version,
    ))
      all.receive(env);
    expect(first, `seed ${seed}: every write is in`).toEqual(reference());
    all.destroy();
  }
  for (const t of tabs) t.injector.destroy();
}

const REAL_WALKS = 600;
const realTimeout = setTimeout;

describe('tabs on one bus: the real tabSync', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(1_700_000_000_000);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('every walk ends with all tabs the same and every write in', async () => {
    for (let seed = 1; seed <= REAL_WALKS; seed++) {
      realWalk(seed);
      // Angular counts what is told in one turn of the event loop, and gives up on too much
      await new Promise((r) => realTimeout(r));
    }
  }, 60_000);
});
