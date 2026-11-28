import { TestBed } from '@angular/core/testing';
import { createRelay } from '@mmstack/mesh-protocol';
import {
  store,
  validateEnvelope,
  type JournalStore,
  type OpEnvelope,
  type WritableSignalStore,
} from '@mmstack/primitives/core';
import fc from 'fast-check';
import { meshSync, type MeshSyncOptions, type MeshSyncRef } from './mesh-sync';
import { directTransport, type MeshTransportFactory } from './transport';
import { kvJournalStore } from './testing/journal-kv';

type Tab = { s: WritableSignalStore<Doc>; mesh: MeshSyncRef<Doc> };

const top = fc.constantFrom('a' as const, 'b' as const, 'c' as const);
const leaf = fc.constantFrom('x' as const, 'y' as const);
// 0 is the initial value: a hold can end where it began
const value = fc.integer({ min: 0, max: 4 });
const anyWrite: fc.Arbitrary<Write> = fc.oneof(
  fc.record({ kind: fc.constant('top' as const), key: top, value }),
  fc.record({ kind: fc.constant('del' as const), key: top }),
  fc.record({ kind: fc.constant('child' as const), key: leaf, value }),
  fc.record({ kind: fc.constant('delParent' as const) }),
  fc.record({ kind: fc.constant('replaceParent' as const), key: leaf, value }),
);
const anyStep: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({ kind: fc.constant('plain' as const), w: anyWrite }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('override' as const),
      ws: fc.array(anyWrite, { maxLength: 2 }),
    }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('undo' as const) }) },
);
// a hold is plain edits and up to three overrides (empty ones and ones undoing the step before included)
const anyHold = fc
  .array(anyStep, { minLength: 1, maxLength: 5 })
  .filter((steps) => steps.filter((x) => x.kind !== 'plain').length <= 3);

const silent: MeshTransportFactory = () => ({
  send: () => undefined,
  onMessage: () => () => undefined,
  onClose: () => () => undefined,
  close: () => undefined,
});

// a fold that is not last-writer-wins on two top-level leaves (the largest live value); c stays
// last-writer-wins
const policies = (['a', 'b'] as const).map((key) => ({
  path: [key],
  merge: (_a: unknown, mine: unknown, theirs: unknown) =>
    Math.max(mine as number, theirs as number),
}));

function tab(
  writer: string,
  transport: MeshTransportFactory,
  over?: Partial<MeshSyncOptions>,
): Tab {
  return TestBed.runInInjectionContext(() => {
    const s = store<Doc>(initial()) as WritableSignalStore<Doc>;
    return {
      s,
      mesh: meshSync(s, { room: 'm', writer, transport, policies, ...over }),
    };
  });
}

const disk = (
  backing: Map<string, unknown>,
  gate?: Promise<void>,
): JournalStore =>
  kvJournalStore({
    get: async (k) => {
      await gate;
      return backing.get(k);
    },
    set: (k, v) => void backing.set(k, v),
    del: (k) => void backing.delete(k),
  });

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) {
    await Promise.resolve();
    TestBed.tick();
  }
}

async function writeEach(t: Tab, ws: readonly Write[]): Promise<void> {
  for (const w of ws) {
    t.s.update((d) => write(d, w));
    TestBed.tick();
    await Promise.resolve();
  }
}

type Scenario = {
  readonly tail: readonly Write[];
  readonly room: readonly Write[] | null; // null: a fresh room nobody joined yet
  readonly held: readonly Step[];
  readonly tailFirst: boolean; // whether the offline tail was written before the room's edits
  readonly heldAt: number; // the wall clock of the held boot, before, between or after the phases
};

// every stamp is the wall clock of its phase: tail and room in the generated order, the held boot at
// `heldAt`
let wall = 0;

type Outcome = {
  readonly docs: Doc[];
  readonly before: Doc;
  readonly after: Doc;
  readonly sent: readonly { who: string; env: OpEnvelope }[];
  readonly statuses: readonly string[];
  readonly heldOrigin: string | null;
};

type Mode = { readonly leaves: boolean };

/** The hold as the user makes it: plain edits, overrides, and overrides restoring the store as it was before the previous step. */
async function holdEach(t: Tab, steps: readonly Step[]): Promise<void> {
  const seen: Doc[] = [];
  for (const step of steps) {
    const before = t.s();
    if (step.kind === 'plain') {
      t.s.update((d) => write(d, step.w));
      TestBed.tick();
    } else {
      const back = seen[seen.length - 1] ?? before;
      t.mesh.sync.override(() => {
        if (step.kind === 'undo') t.s.set(back);
        else for (const w of step.ws) t.s.update((d) => write(d, w));
        TestBed.tick();
      });
    }
    seen.push(before);
    await Promise.resolve();
  }
}

async function run(sc: Scenario, mode: Mode): Promise<Outcome> {
  const relay = createRelay();
  const backing = new Map<string, unknown>();
  const opened: Tab[] = [];
  const sent: { who: string; env: OpEnvelope }[] = [];
  const emit: Partial<MeshSyncOptions> = mode.leaves
    ? { emit: { added: 'leaves' } }
    : {};
  const wire =
    (writer: string): MeshTransportFactory =>
    () => {
      const inner = directTransport(relay, { writer })();
      return {
        ...inner,
        send: (msg) => {
          if (msg.t === 'env') sent.push({ who: writer, env: msg.env });
          inner.send(msg);
        },
      };
    };
  const tailPhase = async (): Promise<void> => {
    if (!sc.tail.length) return;
    const off = tab('wa', silent, {
      ...emit,
      outbox: { key: 'k', store: disk(backing), crossTab: 'off' },
    });
    await settle();
    await writeEach(off, sc.tail);
    await settle();
    off.mesh.close();
    await settle();
  };
  const roomPhase = async (): Promise<void> => {
    if (!sc.room) return;
    const other = tab('wo', wire('wo'), emit);
    opened.push(other);
    await settle();
    await writeEach(other, sc.room);
    await other.mesh.whenAcked();
  };
  try {
    wall = 1000;
    await (sc.tailFirst ? tailPhase() : roomPhase());
    wall = 2000;
    await (sc.tailFirst ? roomPhase() : tailPhase());
    wall = sc.heldAt;
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const t = tab('wa', wire('wa'), {
      ...emit,
      outbox: { key: 'k', store: disk(backing, gate), crossTab: 'off' },
    });
    opened.push(t);
    await settle();
    await holdEach(t, sc.held);
    const before = t.s();
    open();
    await settle();
    await t.mesh.whenAcked();
    const late = tab('wz', wire('wz'), emit);
    opened.push(late);
    await settle();
    return {
      docs: opened.map((x) => x.s()),
      before,
      after: t.s(),
      sent,
      statuses: opened.map((x) => x.mesh.status()),
      heldOrigin: t.mesh.origin(),
    };
  } finally {
    for (const x of opened) x.mesh.close();
  }
}

describe('meshSync held boot: random interleavings against the one-writer rule', () => {
  beforeEach(() => {
    vi.spyOn(Date, 'now').mockImplementation(() => wall);
  });
  afterEach(() => vi.restoreAllMocks());

  const scenarios = (room: fc.Arbitrary<readonly Write[] | null>) =>
    fc.record({
      tail: fc.array(anyWrite, { maxLength: 3 }),
      room,
      held: anyHold,
      tailFirst: fc.boolean(),
      heldAt: fc.constantFrom(500, 1500, 2500, 3000),
    });
  const rooms: [string, fc.Arbitrary<readonly Write[] | null>][] = [
    [
      'a room another writer seeded and edited',
      fc.array(anyWrite, { maxLength: 3 }),
    ],
    ['a fresh room the waiting tab seeds', fc.constant(null)],
  ];

  describe.each<[string, Mode]>([
    ['whole-record adds', { leaves: false }],
    ["leaf adds (emit.added: 'leaves')", { leaves: true }],
  ])('%s', (_m, mode) => {
    // held envelopes that wrote a record anchor and a child under it, over a path the tail or the
    // room also wrote below: the case a held boot used to send ill-formed
    let anchored = 0;
    const agreesWithTheRule = async (sc: Scenario): Promise<void> => {
      const { docs, before, after, sent, statuses, heldOrigin } = await run(
        sc,
        mode,
      );
      expect(statuses.filter((x) => x !== 'live')).toEqual([]);
      for (const { env } of sent) expect(validateEnvelope(env)).toBeNull();
      // a fresh room is created by the waiting tab's seed, which carries the tail and the hold
      if (!sc.room) {
        const own = sent.filter((x) => x.env.origin === heldOrigin);
        expect(own.map((x) => !!x.env.seed)).toEqual([true]);
      }
      if (mode.leaves) anchored += anchorsOverOthers(sc, sent, heldOrigin);
      const final = docs[docs.length - 1];
      for (const d of docs.slice(0, -1)) expect(d).toEqual(final);
      const oracle = concurrentOracle(sc, mode);
      expect(final).toEqual(oracle.doc);
      // nothing else touched what the hold wrote: the tab shows it as the user left it
      if (!oracle.contested) {
        for (const path of oracle.heldPaths)
          expect(valueAt(after, path)).toEqual(valueAt(before, path));
      }
    };

    it.each(rooms)(
      'into %s: no tab is ejected, every envelope is well-formed, every replica agrees, and the document is the fold of tail, room and held segments, the hold replacing what the tail wrote at a path it writes',
      async (label, room) => {
        anchored = 0;
        await fc.assert(fc.asyncProperty(scenarios(room), agreesWithTheRule), {
          numRuns: 200,
        });
        // into a fresh room no held envelope is sent as itself: the seed carries the hold
        if (mode.leaves) expect(anchored > 0).toBe(label !== rooms[1][0]);
      },
    );
  });
});

/** Held envelopes with an empty-record anchor and a set under it, at a path the tail or the room wrote below. */
function anchorsOverOthers(
  sc: Scenario,
  sent: readonly { who: string; env: OpEnvelope }[],
  heldOrigin: string | null,
): number {
  const othersWroteBelow = (p: readonly unknown[]): boolean =>
    p.length === 1 &&
    p[0] === 'n' &&
    [...sc.tail, ...(sc.room ?? [])].some(
      (w) => w.kind === 'child' || w.kind === 'replaceParent',
    );
  let count = 0;
  for (const { env } of sent) {
    if (env.origin !== heldOrigin) continue;
    for (let i = 0; i < env.ops.length; i++) {
      const a = env.ops[i];
      if (a.kind !== 'set' || !isRec(a.next) || Object.keys(a.next).length)
        continue;
      const child = env.ops
        .slice(i + 1)
        .some(
          (o) =>
            o.kind === 'set' &&
            o.path.length === a.path.length + 1 &&
            a.path.every((seg, k) => o.path[k] === seg),
        );
      if (child && othersWroteBelow(a.path)) count++;
    }
  }
  return count;
}

// The oracle: the one-writer rule written from its prose, in its own primitives (no engine code).
// A writer's op cites the live values it observed at that path, and a write at a path also retires
// every live value it observed below it, unless what that writer sees there already abstains. The
// offline tail tab and the room writer observe only their own writes; the held writes observe
// nothing of the tail or the room, only the hold's own earlier writes. The tail and the hold are one
// journal and so one origin, and a register holds one value per origin: an entry a writer adds at a
// path replaces that origin's older live entry there, observed or not. The hold is ordered envelopes
// by one writer: a plain segment runs until an override, each override that changed something is its
// own envelope, a later plain segment follows. An op's epoch is the highest epoch its writer ever
// wrote at that path (the tail and the hold are one writer), plus 1 inside an override. Among the
// live values at a path the highest epoch wins, then a value beats a retire marker, then the newest
// stamp; on a and b the largest live value at the winning epoch shows unless the winner is a delete.
// Held envelopes are stamped one after another at their wall clock, or just after the restored tail
// when the tail's clock is ahead. A value shows only if every ancestor that holds a decision is a
// record containing the way down. A fresh room is seeded by the waiting tab with its own document.

type Doc = Record<string, unknown>;
type Write =
  | { kind: 'top'; key: 'a' | 'b' | 'c'; value: number }
  | { kind: 'del'; key: 'a' | 'b' | 'c' }
  | { kind: 'child'; key: 'x' | 'y'; value: number }
  | { kind: 'delParent' }
  | { kind: 'replaceParent'; key: 'x' | 'y'; value: number };

const initial = (): Doc => ({ a: 0, b: 0, c: 0, n: { x: 0, y: 0 } });

function write(d: Doc, w: Write): Doc {
  switch (w.kind) {
    case 'top':
      return { ...d, [w.key]: w.value };
    case 'del': {
      const { [w.key]: _gone, ...rest } = d;
      return rest;
    }
    case 'child':
      return { ...d, n: { ...(d['n'] as Doc | undefined), [w.key]: w.value } };
    case 'delParent': {
      const { n: _gone, ...rest } = d;
      return rest;
    }
    case 'replaceParent':
      return { ...d, n: { [w.key]: w.value } };
  }
}

type Step =
  | { kind: 'plain'; w: Write }
  | { kind: 'override'; ws: readonly Write[] }
  | { kind: 'undo' };

type Path = readonly string[];
type Edit = { path: Path; kind: 'set' | 'delete'; value?: unknown };

const isRec = (v: unknown): v is Doc =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const same = (a: unknown, b: unknown): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

/**
 * The edits that turn `from` into `to`: records key by key, anything else whole. With `leaves`, an
 * added record is an empty-record set followed by its children, recursively.
 */
function edits(
  from: unknown,
  to: unknown,
  leaves: boolean,
  path: Path = [],
): Edit[] {
  if (same(from, to)) return [];
  if (!isRec(from) || !isRec(to)) return [{ path, kind: 'set', value: to }];
  const out: Edit[] = [];
  for (const k of Object.keys(from))
    if (!(k in to)) out.push({ path: [...path, k], kind: 'delete' });
  for (const k of Object.keys(to)) {
    if (!(k in from)) out.push(...added(to[k], [...path, k], leaves));
    else out.push(...edits(from[k], to[k], leaves, [...path, k]));
  }
  return out;
}

function added(value: unknown, path: Path, leaves: boolean): Edit[] {
  if (!leaves || !isRec(value)) return [{ path, kind: 'set', value }];
  return [
    { path, kind: 'set', value: {} },
    ...Object.keys(value).flatMap((k) => added(value[k], [...path, k], true)),
  ];
}

type Who = 'tail' | 'room' | 'held';
type Entry = {
  who: Who;
  stamp: number;
  epoch: number;
  kind: 'set' | 'delete' | 'retire';
  value?: unknown;
  live: boolean;
};

const writerOf = (who: Who): string => (who === 'room' ? 'wo' : 'wa');
// what each writer's own replica holds when it writes: the held tab has restored the tail
const viewOf: Record<Who, readonly Who[]> = {
  tail: ['tail'],
  room: ['room'],
  held: ['tail', 'held'],
};

const outranks = (a: Entry, b: Entry): boolean => {
  if (a.epoch !== b.epoch) return a.epoch > b.epoch;
  const ka = a.kind === 'retire' ? 0 : 1;
  const kb = b.kind === 'retire' ? 0 : 1;
  if (ka !== kb) return ka > kb;
  if (a.stamp !== b.stamp) return a.stamp > b.stamp;
  return writerOf(a.who) > writerOf(b.who);
};

class World {
  readonly regs = new Map<string, { path: Path; entries: Entry[] }>();
  // per writer and path, the highest epoch it ever wrote there
  private readonly floors = new Map<string, number>();
  private reg(path: Path) {
    const key = JSON.stringify(path);
    let r = this.regs.get(key);
    if (!r) this.regs.set(key, (r = { path, entries: [] }));
    return r;
  }
  private below(path: Path) {
    return [...this.regs.values()].filter(
      (r) =>
        r.path.length > path.length && path.every((s, i) => r.path[i] === s),
    );
  }
  private floorKey(who: Who, path: Path): string {
    return `${writerOf(who)} ${JSON.stringify(path)}`;
  }
  private top(entries: readonly Entry[]): Entry | undefined {
    return entries
      .filter((e) => e.live)
      .reduce<Entry | undefined>(
        (best, e) => (!best || outranks(e, best) ? e : best),
        undefined,
      );
  }
  /** One envelope: every cite, retirement and epoch is decided against the state before it. */
  write(who: Who, stamp: number, list: readonly Edit[], bump = false) {
    const sees = (e: Entry) => e.live && e.who === who;
    const sameOrigin = (e: Entry) =>
      e.live && writerOf(e.who) === writerOf(who);
    const epochAt = (path: Path) =>
      (this.floors.get(this.floorKey(who, path)) ?? 0) + (bump ? 1 : 0);
    const retired: Entry[] = [];
    const markers: { path: Path; epoch: number }[] = [];
    for (const e of list) {
      retired.push(...this.reg(e.path).entries.filter(sameOrigin));
      for (const d of this.below(e.path)) {
        const seen = d.entries.filter(sees);
        if (!seen.length) continue;
        const mine = this.top(
          d.entries.filter((x) => viewOf[who].includes(x.who)),
        );
        if (mine?.kind === 'retire') continue; // already abstaining where this writer looks
        retired.push(...seen, ...d.entries.filter(sameOrigin));
        markers.push({ path: d.path, epoch: epochAt(d.path) });
      }
    }
    const added = [
      ...markers.map((m) => ({
        ...m,
        kind: 'retire' as const,
        value: undefined,
      })),
      ...list.map((e) => ({
        path: e.path,
        epoch: epochAt(e.path),
        kind: e.kind,
        value: e.value,
      })),
    ];
    for (const e of retired) e.live = false;
    for (const a of added) {
      this.reg(a.path).entries.push({
        who,
        stamp,
        epoch: a.epoch,
        kind: a.kind,
        value: a.value,
        live: true,
      });
      const key = this.floorKey(who, a.path);
      this.floors.set(key, Math.max(this.floors.get(key) ?? 0, a.epoch));
    }
  }
  private decision(path: Path): Entry | undefined {
    const entries = this.regs.get(JSON.stringify(path))?.entries ?? [];
    const top = this.top(entries);
    if (!top || top.kind === 'retire') return undefined;
    // the policy leaves: the largest live value at the winning epoch, unless the winner deletes
    if (
      top.kind === 'set' &&
      path.length === 1 &&
      ['a', 'b'].includes(path[0])
    ) {
      const values = entries
        .filter((e) => e.live && e.kind === 'set' && e.epoch === top.epoch)
        .map((e) => e.value as number);
      return { ...top, value: Math.max(...values) };
    }
    return top;
  }
  private reaches(value: unknown, rel: Path): boolean {
    let cur = value;
    for (const seg of rel.slice(0, -1)) {
      if (!isRec(cur) || !(seg in cur)) return false;
      cur = cur[seg];
    }
    return isRec(cur);
  }
  private shows(path: Path): boolean {
    let holder: { path: Path; at: Entry } | undefined;
    for (let len = 0; len < path.length; len++) {
      const at = this.decision(path.slice(0, len));
      if (!at) continue;
      if (
        holder &&
        (holder.at.kind !== 'set' ||
          !this.reaches(holder.at.value, path.slice(holder.path.length, len)))
      )
        return false;
      holder = { path: path.slice(0, len), at };
    }
    if (!holder) return true;
    return (
      holder.at.kind === 'set' &&
      this.reaches(holder.at.value, path.slice(holder.path.length))
    );
  }
  document(base: Doc): Doc {
    const rootAt = this.decision([]);
    let doc: unknown = rootAt?.kind === 'set' ? rootAt.value : base;
    const regs = [...this.regs.values()]
      .filter((r) => r.path.length > 0)
      .sort(
        (x, y) =>
          x.path.length - y.path.length ||
          (JSON.stringify(x.path) < JSON.stringify(y.path) ? -1 : 1),
      );
    for (const r of regs) {
      const at = this.decision(r.path);
      if (!at || !this.shows(r.path)) continue;
      doc = put(doc, r.path, at);
    }
    return doc as Doc;
  }
}

function put(tree: unknown, rel: Path, at: Entry): unknown {
  if (!isRec(tree)) return tree;
  const [head, ...rest] = rel;
  const copy = { ...tree };
  if (!rest.length) {
    if (at.kind === 'delete') delete copy[head];
    else copy[head] = at.value;
    return copy;
  }
  copy[head] = put(head in tree ? tree[head] : {}, rest, at);
  return copy;
}

/** Each write is its own envelope, stamped in order inside its phase; returns the last stamp. */
function replay(
  world: World,
  who: Who,
  from: number,
  ws: readonly Write[],
  touched: Path[],
  leaves: boolean,
): number | undefined {
  let doc = initial();
  let stamp = from;
  let last: number | undefined;
  for (const w of ws) {
    const next = write(doc, w);
    const list = edits(doc, next, leaves);
    touched.push(...list.map((e) => e.path));
    if (list.length) world.write(who, (last = ++stamp), list);
    doc = next;
  }
  return last;
}

/** The hold's envelopes in order: what each changed, and whether it is an override. */
function segments(
  steps: readonly Step[],
  leaves: boolean,
): { list: Edit[]; bump: boolean }[] {
  const out: { list: Edit[]; bump: boolean }[] = [];
  const seen: Doc[] = [];
  let from = initial();
  let cur = initial();
  for (const step of steps) {
    const before = cur;
    if (step.kind === 'plain') cur = write(cur, step.w);
    else {
      const after =
        step.kind === 'undo'
          ? (seen[seen.length - 1] ?? before)
          : step.ws.reduce(write, cur);
      const own = edits(before, after, leaves);
      if (own.length) {
        const plain = edits(from, before, leaves);
        if (plain.length) out.push({ list: plain, bump: false });
        out.push({ list: own, bump: true });
        from = after;
      }
      cur = after;
    }
    seen.push(before);
  }
  const last = edits(from, cur, leaves);
  if (last.length) out.push({ list: last, bump: false });
  return out;
}

const related = (x: Path, y: Path): boolean => {
  const n = Math.min(x.length, y.length);
  return x.slice(0, n).every((s, i) => y[i] === s);
};

function valueAt(doc: unknown, path: Path): unknown {
  let cur = doc;
  for (const seg of path) {
    if (!isRec(cur) || !(seg in cur)) return undefined;
    cur = cur[seg];
  }
  return cur;
}

function concurrentOracle(
  sc: Scenario,
  { leaves }: Mode,
): {
  doc: Doc;
  heldPaths: Path[];
  contested: boolean;
} {
  const world = new World();
  const others: Path[] = [];
  const [tailAt, roomAt] = sc.tailFirst ? [1000, 2000] : [2000, 1000];
  const tailLast = replay(world, 'tail', tailAt, sc.tail, others, leaves);
  if (sc.room) {
    world.write('room', roomAt, [{ path: [], kind: 'set', value: initial() }]);
    replay(world, 'room', roomAt, sc.room, others, leaves);
  }
  // the restored clock keeps the held stamps after the tail, inside the tail's phase
  const heldStamp =
    tailLast !== undefined && sc.heldAt < tailAt ? tailAt + 10 : sc.heldAt;
  const segs = segments(sc.held, leaves);
  segs.forEach((seg, i) =>
    world.write('held', heldStamp + i, seg.list, seg.bump),
  );
  const heldPaths = segs.flatMap((seg) => seg.list.map((e) => e.path));
  // with no room writer there is no root decision: the waiting tab's own document seeds the room
  return {
    doc: world.document(initial()),
    heldPaths,
    contested: heldPaths.some((h) => others.some((o) => related(h, o))),
  };
}
