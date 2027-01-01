import {
  createEnvironmentInjector,
  EnvironmentInjector,
  untracked,
} from '@angular/core';
import { TestBed } from '@angular/core/testing';
import {
  createStoreContext,
  store,
  validateEnvelope,
} from '@mmstack/primitives/core';
import {
  createWorkerHost,
  storeFrontierEquals,
  type StoreFrontier,
  type WorkerEnvelope,
} from '@mmstack/worker/host';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { manualLink } from '../testing/harness';
import {
  REPAIRED,
  frontierOf,
  initial,
  machine,
  type Bounds,
  type State,
  type Step,
} from '../testing/routed-write-model';
import {
  connectWorker,
  WorkerCrashedError,
  WorkerWriteRefusedError,
} from './connect-worker';
import { workerStore } from './worker-store';

// Two seeded walks of the routed write on the real host and two real replicas, one that writes
// (`a`) and one that only reads (`b`).
//
// The first walk runs beside the model of `routed-write.model.spec.ts`. Each step is one the model
// allows; it is done on both, and then all that can be seen of the real ends is compared: the
// documents, what each writer was told, the connections, what `applied` compares equal with, and
// the messages that wait in each queue.
//
// The second walk has no model beside it. Its writes build on each other (a container and a later
// write inside it, deletes, arrays), which a document that is a set of writes cannot show. Each
// time nothing is in flight any more, both replicas must hold the owner's document.
//
// Nothing moves on a link until the walk delivers it. Every write leaves a mark of its own, `a:1`
// for the first of the replica and `o0:1` for the first of the first owner. A write the door refuses sets
// an empty key, which no path may hold; a write the port cannot carry holds a function. A failure
// names its seed and the steps up to it, and a seed always walks the same way.
//
// NON-COVERAGE: a raise in a `receive` on either side, a peer of another protocol version, more
// than one writing replica, several replicas on one connection, a replica or a connection that is
// destroyed, a recipe that does more than edit, and a step taken between a store write and its
// stamp.

vi.setConfig({ testTimeout: 120_000 });

const SEEDS = 200;
const STEPS = 60;
/** How often a step is a new act and not the arrival of something on its way. */
const ACT = 0.3;
/** How often what a dropped connection had posted may move while anything else can. */
const LATE = 0.25;

type Doc = {
  cells: Record<string, number>;
  bad: Record<string, Record<string, number>>;
  tree: Record<string, unknown>;
};
type Kind = 'ok' | 'bad' | 'raw';
type Sync = Extract<WorkerEnvelope, { type: 'store:sync' }>;
type Answer = Extract<WorkerEnvelope, { type: 'store:answer' }>;
type Derivation = { readonly of: StoreFrontier; readonly doc: Doc };
type Edit = (tree: Doc['tree']) => Doc['tree'];

const MARKS = Array.from({ length: 12 }, (_, i) => i + 1).flatMap((n) => [
  `a:${n}`,
  `o0:${n}`,
  `o1:${n}`,
]);

const start = (): Doc => ({
  cells: {},
  bad: Object.fromEntries(MARKS.map((mark) => [mark, {}])),
  tree: {},
});

const write =
  (mark: string, kind: Kind, edit: Edit = (tree) => tree) =>
  (doc: Doc): Doc => {
    const tree = edit(doc.tree);
    if (kind === 'bad')
      return { ...doc, tree, bad: { ...doc.bad, [mark]: { '': 1 } } };
    const value = kind === 'raw' ? ((() => 1) as unknown as number) : 1;
    return { ...doc, tree, cells: { ...doc.cells, [mark]: value } };
  };

const holds = (doc: Doc | undefined, mark: string): boolean =>
  !!doc && (mark in doc.cells || '' in (doc.bad[mark] ?? {}));

const isSync = (m: WorkerEnvelope): m is Sync => m.type === 'store:sync';
const isAnswer = (m: WorkerEnvelope): m is Answer => m.type === 'store:answer';

const task = () => new Promise<void>((r) => setTimeout(r));

class Random {
  constructor(private seed: number) {}

  next(): number {
    this.seed = (this.seed + 0x6d2b79f5) | 0;
    let t = Math.imul(this.seed ^ (this.seed >>> 15), 1 | this.seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  chance(p: number): boolean {
    return this.next() < p;
  }

  pick<T>(from: readonly T[]): T {
    return from[Math.floor(this.next() * from.length)];
  }
}

/** Picks what moves next. A late write mostly waits, so that newer ones can overtake it. */
const pickMove = <T>(
  random: Random,
  moves: readonly T[],
  isLate: (move: T) => boolean,
): T => {
  const others = moves.filter((move) => !isLate(move));
  return random.pick(others.length && !random.chance(LATE) ? others : moves);
};

/** What was seen on the real ends, over all seeds of a walk. */
const nothingSeen = () => ({
  answersTaken: 0,
  answersRefused: 0,
  unsent: 0,
  heldThenPosted: 0,
  drops: 0,
  readerDrops: 0,
  replacedOwners: 0,
  readerGaps: 0,
  lateTaken: 0,
  lateAtOrBelowTheNumber: 0,
});
type Seen = ReturnType<typeof nothingSeen>;

/** One client: its connections, oldest first, and its replica. */
class End {
  private readonly injector = createEnvironmentInjector(
    [],
    TestBed.inject(EnvironmentInjector),
  );
  readonly links: ReturnType<typeof manualLink>[] = [];
  /** Per connection, the writes handed to the port. */
  readonly attempts: Sync[][] = [];
  readonly thrown: unknown[] = [];
  /** What the owner answered, on any connection, in the order answered. */
  readonly answers: string[] = [];
  /** The last derivation that arrived on this end's port. */
  derivation: Derivation | null = null;
  readonly worker = connectWorker(() => this.spawn(), {
    injector: this.injector,
  });
  readonly replica = workerStore<Doc>(this.worker, 'room', {
    injector: this.injector,
    defaultValue: start(),
  });

  private spawn() {
    const link = manualLink();
    const attempts: Sync[] = [];
    const post = link.client.postMessage;
    link.client.postMessage = (m) => {
      if (isSync(m as WorkerEnvelope)) attempts.push(m as Sync);
      try {
        post(m);
      } catch (e) {
        this.thrown.push(e);
        throw e;
      }
    };
    const reply = link.host.postMessage;
    link.host.postMessage = (m) => {
      const message = m as WorkerEnvelope;
      if (isAnswer(message))
        this.answers.push(`${message.version} ${message.refused ?? 'taken'}`);
      reply(m);
    };
    this.links.push(link);
    this.attempts.push(attempts);
    return link.client;
  }

  get link() {
    return this.links[this.links.length - 1];
  }

  get connected(): boolean {
    return untracked(this.worker.connected);
  }

  get unknown(): boolean {
    return untracked(this.replica.applied).instance === '';
  }

  get value(): Doc | undefined {
    return untracked(this.replica.value);
  }

  destroy(): void {
    this.injector.destroy();
  }
}

/** What the caller of a `write()` heard, and which owner lived then. */
type Told = { state: string; generation?: number };
type Written = { readonly kind: Kind; readonly told: Told | null };

class World {
  private owned = store<Doc>(start(), createStoreContext());
  private host = createWorkerHost({ stores: { room: this.owned } });
  /** Subscribed to the owner by hand, so that every envelope the owner posts is seen once. */
  private tap = this.listen();
  private readonly derivations = new Map<WorkerEnvelope, Derivation>();
  generation = 0;
  readonly a = new End();
  readonly b = new End();
  /** Dropped connections of `a` with writes the owner has not met, oldest first. */
  late: End['link'][] = [];
  readonly writes: Written[] = [];
  private ownerKinds: Kind[] = [];
  private readonly steps: string[] = [];

  constructor(
    private readonly seed: number,
    private readonly seen: Seen,
  ) {}

  /** The seed and the steps so far, for the message of a failure. */
  get where(): string {
    return `seed ${this.seed}, step ${this.steps.length}:\n${this.steps.join('\n')}`;
  }

  /** One step of a walk, under the name a failure shows. */
  async step(label: string, run: () => void | Promise<void>): Promise<void> {
    this.steps.push(label);
    await run();
    this.checkStep();
  }

  private listen() {
    const link = manualLink();
    this.host.connect(link.host);
    link.client.postMessage({
      type: 'store:subscribe',
      store: 'room',
      clientId: 'tap',
    });
    link.deliver('up');
    return link;
  }

  /** Binds the newest port to the owner of this moment and completes the handshake. */
  async connect(end: End): Promise<void> {
    const { link } = end;
    expect(
      link.up.map((m) => m.type),
      this.where,
    ).toEqual(['hello']);
    this.host.connect(link.host);
    link.deliver('up');
    await task();
    expect(
      link.down.map((m) => m.type),
      this.where,
    ).toEqual(['ready']);
    link.deliver('down');
    await task();
    expect(end.connected, this.where).toBe(true);
  }

  async deliverUp(end: End): Promise<void> {
    end.link.deliver('up');
    await task();
  }

  async deliverDown(end: End): Promise<void> {
    const { link } = end;
    const next = link.down[0];
    const derivation = this.derivations.get(next);
    if (derivation) {
      link.down.shift();
      end.derivation = derivation;
      return;
    }
    const known = !end.unknown;
    const posted = link.up.filter(isSync).length;
    link.deliver('down');
    if (next.type === 'store:checkpoint')
      this.seen.heldThenPosted += link.up.filter(isSync).length - posted;
    if (isAnswer(next))
      this.seen[next.refused ? 'answersRefused' : 'answersTaken']++;
    // a valid envelope makes a reader forget what it applied for one reason only
    if (end === this.b && isSync(next) && known && end.unknown)
      if (validateEnvelope(next.env) === null) this.seen.readerGaps++;
    await task();
  }

  async deliverLate(link: End['link']): Promise<void> {
    const before = link.down.length;
    link.deliver('up');
    if (!link.up.length) this.lose(link);
    const answers = link.down.slice(before).filter(isAnswer);
    expect(answers, this.where).toHaveLength(1);
    if (answers[0].refused === undefined) this.seen.lateTaken++;
    if (answers[0].refused === 'order') this.seen.lateAtOrBelowTheNumber++;
    await task();
  }

  lose(link: End['link']): void {
    this.late = this.late.filter((l) => l !== link);
  }

  private hangUp(end: End): void {
    const { link } = end;
    end.worker.restart();
    expect(end.link, this.where).not.toBe(link);
    expect(end.connected, this.where).toBe(false);
  }

  /** The connection drops and the owner is kept: what `a` had posted can still arrive. */
  async drop(end: End): Promise<void> {
    const { link } = end;
    this.hangUp(end);
    this.seen[end === this.a ? 'drops' : 'readerDrops']++;
    link.up.splice(0, link.up.length, ...link.up.filter(isSync));
    if (link.up.length) this.late.push(link);
    await task();
  }

  async replaceOwner(): Promise<void> {
    this.checkOwnerWrites();
    this.host.dispose();
    this.owned = store<Doc>(start(), createStoreContext());
    this.host = createWorkerHost({ stores: { room: this.owned } });
    this.tap = this.listen();
    this.ownerKinds = [];
    this.generation++;
    this.seen.replacedOwners++;
    for (const end of [this.a, this.b]) if (end.connected) this.hangUp(end);
    this.late = [];
    await task();
  }

  ask(): void {
    this.a.link.client.postMessage({
      type: 'store:subscribe',
      store: 'room',
      clientId: this.a.worker.clientId,
    });
  }

  /** Puts what the owner holds now, with its frontier, behind all that is on its way to an end. */
  derive(): void {
    for (const end of [this.a, this.b]) {
      if (!end.connected) continue;
      const marker = { type: 'derivation' } as unknown as WorkerEnvelope;
      this.derivations.set(marker, {
        of: untracked(this.host.frontiers.room),
        doc: structuredClone(this.document),
      });
      end.link.down.push(marker);
    }
  }

  async ownerWrites(kind: Kind, edit?: Edit): Promise<void> {
    this.ownerKinds.push(kind);
    this.owned.update(
      write(`o${this.generation}:${this.ownerKinds.length}`, kind, edit),
    );
    this.host.flush();
    await task();
  }

  /** The next write of `a`, through `write()` or on the store. */
  async replicaWrites(
    kind: Kind,
    promise: boolean,
    edit?: Edit,
  ): Promise<void> {
    const change = write(`a:${this.writes.length + 1}`, kind, edit);
    const { replica } = this.a;
    if (promise) {
      const told: Told = { state: 'pending' };
      this.writes.push({ kind, told });
      replica
        .write((draft) => draft.update(change))
        .then(
          () => {
            told.state = 'taken';
            told.generation = this.generation;
          },
          (error) => {
            told.state = this.nameOf(error);
          },
        );
    } else {
      this.writes.push({ kind, told: null });
      replica.store.update(change);
    }
    await task();
  }

  private nameOf(error: unknown): string {
    if (error instanceof WorkerWriteRefusedError) return 'refused';
    if (this.a.thrown.includes(error)) return 'unsent';
    if (error instanceof WorkerCrashedError) {
      if (error.message.includes('answered')) return 'unanswered';
      if (error.message.includes('sent')) return 'unposted';
    }
    return String(error);
  }

  /** Per write, what its maker was told. Nothing says that a store write is taken. */
  outcomes(): string[] {
    const listed = untracked(this.a.replica.failedWrites);
    return this.writes.map(({ told }, i) => {
      const entries = listed.filter((e) => e.version === i + 1);
      for (const e of entries)
        expect(this.nameOf(e.error), this.where).toBe(e.outcome);
      return [told?.state ?? [], ...entries.map((e) => e.outcome)]
        .flat()
        .join(' and ');
    });
  }

  get document(): Doc {
    return untracked(this.owned);
  }

  /** The predicate an app asks, against the owner as it is now. */
  current(end: End): boolean {
    return storeFrontierEquals(
      untracked(this.host.frontiers.room),
      untracked(end.replica.applied),
    );
  }

  originOf(env: Sync['env']): string {
    return env.origin === `${this.host.hostId}:room`
      ? `o${this.generation}`
      : 'a';
  }

  setOf(doc: Doc | undefined): string[] {
    return MARKS.filter((mark) => holds(doc, mark)).sort();
  }

  /** What must be true after every step, whatever the writes were. */
  checkStep(): void {
    this.outcomes().forEach((outcome, i) => {
      const { kind, told } = this.writes[i];
      const held = holds(this.document, `a:${i + 1}`);
      if (kind === 'ok')
        expect(outcome, this.where).not.toMatch(/refused|unsent/);
      if (/refused|unsent|unposted/.test(outcome))
        expect(held, this.where).toBe(false);
      if (told?.generation === this.generation)
        expect(held, this.where).toBe(true);
    });
    for (const { derivation, replica, value } of [this.a, this.b])
      if (
        derivation &&
        storeFrontierEquals(derivation.of, untracked(replica.applied))
      )
        expect(value, this.where).toStrictEqual(derivation.doc);
  }

  /** What must be true when nothing is in flight. */
  checkSettled(): void {
    for (const end of [this.a, this.b]) {
      expect(end.value, this.where).toStrictEqual(this.document);
      expect(this.current(end), this.where).toBe(true);
    }
    expect(this.outcomes(), this.where).not.toContain('pending');
  }

  private checkOwnerWrites(): void {
    const sent = this.tap.down
      .filter(isSync)
      .filter(({ env }) => this.originOf(env) !== 'a');
    expect(
      sent.map(({ env }) => env.version),
      this.where,
    ).toEqual(this.ownerKinds.map((_, i) => i + 1));
    expect(
      sent.map(({ env }) => validateEnvelope(env)),
      this.where,
    ).toEqual(
      this.ownerKinds.map((kind) => (kind === 'bad' ? 'path-empty' : null)),
    );
  }

  /** At the end of a seed: the order of what was posted, and that every fault was one. */
  checkEnd(): void {
    this.checkOwnerWrites();
    for (const attempts of this.a.attempts) {
      const versions = attempts.map((m) => m.env.version);
      expect(versions, this.where).toEqual(
        [...new Set(versions)].sort((x, y) => x - y),
      );
    }
    const outcomes = this.outcomes();
    this.seen.unsent += outcomes.filter((o) => o === 'unsent').length;
    const attempts = this.a.attempts.flat();
    this.writes.forEach(({ kind }, i) => {
      const own = attempts.filter((m) => m.env.version === i + 1);
      expect(own, this.where).toHaveLength(outcomes[i] === 'unposted' ? 0 : 1);
      for (const m of own) {
        expect(
          m.env.ops.some((op) => op.path.includes(`a:${i + 1}`)),
          this.where,
        ).toBe(true);
        if (kind === 'raw')
          expect(() => structuredClone(m), this.where).toThrow();
        else
          expect(validateEnvelope(m.env), this.where).toBe(
            kind === 'bad' ? 'path-empty' : null,
          );
      }
    });
  }

  destroy(): void {
    this.a.destroy();
    this.b.destroy();
    this.host.dispose();
  }
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => vi.restoreAllMocks());

describe('a seeded walk beside the model', () => {
  const ROOM: Bounds = {
    writes: 6,
    refusable: 2,
    unsendable: 2,
    ownerWrites: 3,
    ownerRefusable: 1,
    drops: 2,
    restarts: 1,
    derivations: 2,
    extraSubscribes: 1,
    reader: true,
    readerDrops: 1,
    late: true,
  };
  const model = machine(REPAIRED);
  type ModelEnd = State['a'];

  const expected = (s: State) => {
    const end = (r: ModelEnd) => ({
      shown: r.shown,
      connected: r.phase !== 'down',
      unknown: r.inst === -1,
      current:
        r.inst === s.owner.gen &&
        sameNumbers(r.applied, frontierOf(s.owner.held)),
      up: r.up.map((m) => (m[0] === 'sub' ? 'subscribe' : `write ${m[1]}`)),
      down: r.down.map((m) => {
        if (m[0] === 'ckpt') return 'checkpoint';
        if (m[0] === 'env') return `envelope ${m[1]}:${m[2]}`;
        if (m[0] === 'ans') return `${m[2] ? 'refused' : 'taken'} ${m[1]}`;
        return 'derivation';
      }),
    });
    return {
      held: s.owner.held,
      a: end(s.a),
      b: end(s.b as ModelEnd),
      late: s.stale.map((queue) => queue.map(([v]) => v)),
      outcomes: s.ledger.map(({ promise, outcome }): string => {
        if (promise) return outcome || 'pending';
        return outcome === 'taken' ? '' : outcome;
      }),
    };
  };

  const isLate = ({ label }: Step): boolean =>
    /^owner takes late|dropped connection/.test(label);

  const sameNumbers = (
    x: Readonly<Record<string, number>>,
    y: Readonly<Record<string, number>>,
  ): boolean =>
    Object.keys(x).length === Object.keys(y).length &&
    Object.keys(x).every((k) => x[k] === y[k]);

  const found = (w: World): ReturnType<typeof expected> => {
    const end = (e: End) => ({
      shown: w.setOf(e.value),
      connected: e.connected,
      unknown: e.unknown,
      current: w.current(e),
      up: e.link.up
        .filter((m) => m.type !== 'hello')
        .map((m) => (isSync(m) ? `write ${m.env.version}` : 'subscribe')),
      down: e.link.down.map((m) => {
        if (isSync(m)) return `envelope ${w.originOf(m.env)}:${m.env.version}`;
        if (isAnswer(m))
          return `${m.refused ? 'refused' : 'taken'} ${m.version}`;
        return m.type.replace('store:', '');
      }),
    });
    return {
      held: w.setOf(w.document),
      a: end(w.a),
      b: end(w.b),
      late: w.late.map((l) => l.up.filter(isSync).map((m) => m.env.version)),
      outcomes: w.outcomes(),
    };
  };

  /** Does on the real ends what the label of a step says. */
  async function act(w: World, label: string): Promise<void> {
    const made =
      /^(a|owner) writes \d+ \((\w+)(?:, (store|write\(\)))?\)$/.exec(label);
    if (made) {
      const kind = made[2] as Kind;
      return made[1] === 'owner'
        ? w.ownerWrites(kind)
        : w.replicaWrites(kind, made[3] === 'write()');
    }
    const late =
      /^owner takes late w (\d+)|^what a dropped connection posted from (\d+) on is lost$/.exec(
        label,
      );
    if (late) {
      const v = Number(late[1] ?? late[2]);
      const link = w.late.find(
        ({ up }) => isSync(up[0]) && up[0].env.version === v,
      );
      if (!link) throw new Error(`no dropped connection holds write ${v}`);
      return late[1] ? w.deliverLate(link) : w.lose(link);
    }
    switch (label) {
      case 'the owner is replaced':
        return w.replaceOwner();
      case 'owner publishes a derivation':
        return w.derive();
      case 'a asks for a checkpoint':
        return w.ask();
    }
    const end = / b( |$)|^b /.test(label) ? w.b : w.a;
    if (/^[ab] connects$/.test(label)) return w.connect(end);
    if (/^the connection of [ab] drops$/.test(label)) return w.drop(end);
    if (/^owner takes .* from [ab]$/.test(label)) return w.deliverUp(end);
    if (/^[ab] takes /.test(label)) return w.deliverDown(end);
    throw new Error(`no step "${label}" on the real ends`);
  }

  async function walk(seed: number, seen: Seen): Promise<void> {
    const random = new Random(seed);
    const w = new World(seed, seen);
    let s = initial(ROOM);
    const answers: string[] = [];

    const compare = (): void => {
      expect(model.violations(s), w.where).toEqual([]);
      expect(found(w), w.where).toEqual(expected(s));
      expect(w.a.answers, w.where).toEqual(answers);
      if (!model.quiet(s)) return;
      expect(model.settled(s), w.where).toBe(true);
      w.checkSettled();
    };
    const take = async (step: Step): Promise<void> => {
      const arrived = /^owner takes (?:late )?w (\d+) (\w+)/.exec(step.label);
      if (arrived) {
        const [, v, kind] = arrived;
        const answer = kind === 'bad' ? 'path-empty' : 'taken';
        answers.push(`${v} ${Number(v) <= s.owner.number ? 'order' : answer}`);
      }
      s = step.to;
      await w.step(step.label, () => act(w, step.label));
      compare();
    };

    // the reader is live from the start, and the writer is down
    await w.connect(w.b);
    await w.deliverUp(w.b);
    await w.deliverDown(w.b);
    compare();

    for (let i = 0; i < STEPS; i++) {
      const settling = model.settling(s);
      const acting = model.acting(s);
      if (acting.length && (!settling.length || random.chance(ACT)))
        await take(random.pick(acting));
      else if (settling.length) await take(pickMove(random, settling, isLate));
      else break;
    }
    for (let guard = 0; !model.quiet(s); guard++) {
      if (guard > 500) throw new Error(`does not settle, ${w.where}`);
      await take(pickMove(random, model.settling(s), isLate));
    }
    w.checkEnd();
    w.destroy();
  }

  it('the real ends do what the model does, at every step', async () => {
    const seen = nothingSeen();
    for (let seed = 1; seed <= SEEDS; seed++) await walk(seed, seen);
    for (const [what, times] of Object.entries(seen))
      expect(times, what).toBeGreaterThan(0);
  });
});

describe('a seeded walk with writes that build on each other', () => {
  const nothingBuilt = () => ({
    containers: 0,
    insideAContainer: 0,
    insideOneThatIsNotKept: 0,
    deletes: 0,
    arrays: 0,
    settledWhileWalking: 0,
  });
  type Built = ReturnType<typeof nothingBuilt>;
  type Node = Record<string, unknown>;

  const isNode = (x: unknown): x is Node =>
    typeof x === 'object' && x !== null && !Array.isArray(x);

  const WRITES = 9;
  const OWNER_WRITES = 5;

  let made = 0;

  /** One edit somewhere in the tree. A container names the write that made it, as `by`. */
  const edit =
    (random: Random, w: World, mark: string, built: Built): Edit =>
    (tree) => {
      const value = ++made;
      const into = (node: Node, depth: number): Node => {
        const inner = Object.keys(node).filter((k) => isNode(node[k]));
        if (inner.length && depth < 3 && random.chance(0.6)) {
          const key = random.pick(inner);
          const child = node[key] as Node;
          const by = String(child['by']);
          if (depth === 0) built.insideAContainer++;
          if (by[0] === 'a' && w.writes[Number(by.slice(2)) - 1].kind !== 'ok')
            built.insideOneThatIsNotKept++;
          return { ...node, [key]: into(child, depth + 1) };
        }
        const key = random.pick(['x', 'y', 'z']);
        const present = Object.keys(node).filter((k) => k !== 'by');
        const what = random.next();
        if (what < 0.35) {
          built.containers++;
          return { ...node, [key]: { by: mark } };
        }
        if (what < 0.55 && present.length) {
          built.deletes++;
          const gone = random.pick(present);
          return Object.fromEntries(
            Object.entries(node).filter(([k]) => k !== gone),
          );
        }
        if (what < 0.8) {
          built.arrays++;
          const list = Array.isArray(node['list']) ? node['list'] : [];
          const at = Math.floor(random.next() * (list.length + 1));
          const added = random.chance(0.7) ? [value] : [];
          const removed = random.chance(0.4) ? 1 : 0;
          return {
            ...node,
            list: [...list.slice(0, at), ...added, ...list.slice(at + removed)],
          };
        }
        return { ...node, [key]: value };
      };
      return into(tree, 0);
    };

  async function walk(seed: number, seen: Seen, built: Built): Promise<void> {
    const random = new Random(seed);
    const w = new World(seed, seen);
    const left = {
      owner: OWNER_WRITES,
      ownerBad: 1,
      bad: 2,
      raw: 2,
      drops: 2,
      readerDrops: 1,
      restarts: 1,
      derivations: 3,
    };
    type Move = readonly [string, () => void | Promise<void>];

    const isLate = ([label]: Move): boolean => label.startsWith('late');

    const moves = (): Move[] => {
      const out: Move[] = [];
      for (const [name, end] of [
        ['a', w.a],
        ['b', w.b],
      ] as const) {
        if (!end.connected) {
          out.push([`${name} connects`, () => w.connect(end)]);
          continue;
        }
        if (end.link.up.length)
          out.push([
            `owner takes ${end.link.up[0].type} from ${name}`,
            () => w.deliverUp(end),
          ]);
        if (end.link.down.length)
          out.push([
            `${name} takes ${end.link.down[0].type}`,
            () => w.deliverDown(end),
          ]);
      }
      w.late.forEach((link, i) => {
        out.push([`late write of ${i} arrives`, () => w.deliverLate(link)]);
        out.push([`late writes of ${i} are lost`, () => w.lose(link)]);
      });
      return out;
    };

    const acts = (): Move[] => {
      const out: Move[] = [];
      const n = w.writes.length + 1;
      if (n <= WRITES) {
        const change = (kind: Kind, promise: boolean): Move => [
          `a writes ${n} (${kind}, ${promise ? 'write()' : 'store'})`,
          () => {
            if (kind !== 'ok') left[kind]--;
            return w.replicaWrites(
              kind,
              promise,
              edit(random, w, `a:${n}`, built),
            );
          },
        ];
        const kinds: Kind[] = ['ok', 'ok'];
        if (left.bad) kinds.push('bad');
        if (left.raw) kinds.push('raw');
        for (const kind of kinds) {
          out.push(change(kind, false));
          if (w.a.connected) out.push(change(kind, true));
        }
      }
      if (left.owner)
        for (const kind of left.ownerBad
          ? (['ok', 'ok', 'bad'] as const)
          : ['ok' as const])
          out.push([
            `owner writes (${kind})`,
            () => {
              left.owner--;
              if (kind === 'bad') left.ownerBad--;
              return w.ownerWrites(kind, edit(random, w, 'owner', built));
            },
          ]);
      if (left.drops && w.a.connected)
        out.push([
          'the connection of a drops',
          () => {
            left.drops--;
            return w.drop(w.a);
          },
        ]);
      if (left.readerDrops && w.b.connected)
        out.push([
          'the connection of b drops',
          () => {
            left.readerDrops--;
            return w.drop(w.b);
          },
        ]);
      if (left.restarts)
        out.push([
          'the owner is replaced',
          () => {
            left.restarts--;
            return w.replaceOwner();
          },
        ]);
      if (left.derivations)
        out.push([
          'owner publishes a derivation',
          () => {
            left.derivations--;
            w.derive();
          },
        ]);
      return out;
    };

    const take = async ([label, run]: Move): Promise<void> => {
      await w.step(label, run);
      if (!moves().length) w.checkSettled();
    };
    const settle = async (): Promise<void> => {
      for (let guard = 0; ; guard++) {
        const next = moves();
        if (!next.length) return;
        if (guard > 500) throw new Error(`does not settle, ${w.where}`);
        await take(pickMove(random, next, isLate));
      }
    };

    for (let i = 0; i < STEPS; i++) {
      if (random.chance(0.04)) {
        await settle();
        built.settledWhileWalking++;
      }
      const acting = acts();
      const next = moves();
      if (acting.length && (!next.length || random.chance(ACT)))
        await take(random.pick(acting));
      else if (next.length) await take(pickMove(random, next, isLate));
      else break;
    }
    await settle();
    w.checkEnd();
    w.destroy();
  }

  it('both replicas hold the document of the owner whenever nothing is in flight', async () => {
    const seen = nothingSeen();
    const built = nothingBuilt();
    for (let seed = 1; seed <= SEEDS; seed++) await walk(seed, seen, built);
    for (const [what, times] of Object.entries({ ...seen, ...built }))
      expect(times, what).toBeGreaterThan(0);
  });
});
