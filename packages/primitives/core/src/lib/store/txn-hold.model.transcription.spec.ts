import { signal } from '@angular/core';
import { describe, expect, it, vi } from 'vitest';
import type { Hlc } from './hlc';
import { merge3 } from './fork-store';
import {
  keyedArray,
  opSync,
  positional,
  type MergeContext,
  type OpEnvelope,
} from './op-sync';
import { createStoreContext, toStore } from './store';
import { byValues } from './testing/txn-hold.sync.lockstep';

vi.setConfig({ testTimeout: 240_000 });

// The stand-ins of `txn-hold.model.spec.ts`, pointed at the real code: that model must not be
// kinder than what it stands for.
//
// Copied from the model, word for word: its values, its three merges (`mergeFields`, `mergeSlots`,
// `mergeKeyed`), its registers and how it finds the ops of a write. Below them is its replica with
// no transaction: a plain write waits until the next call, is stamped, and goes out.
//
// Checked:
//   merges     each stand-in gives what the real merge gives (`merge3`, `positional`,
//              `keyedArray`) for an ancestor and two sides: every triple of short arrays, and
//              random ones with rows that share a key, rows with none, and values that are no
//              array
//   registers  the same history of plain writes, deliveries in any order across origins, bumps and
//              hydrates, on two or three real replicas and on the model's: after every act the
//              document, the live writes of every register (kind, value, what it replaced, epoch,
//              stamp), and every envelope (ops, `prev`, `next`, epochs, cites) are the same
//              The list folds from its values alone, as an app's own fold has it: the model knows
//              no stamps. How a list folds by them is in `array-stamps.*`
//   stamps     the two histories in which such a fold of an array loses a write, and that the stamps
//              keep it
//
// NON-COVERAGE:
//   - anything of a transaction: the real replica has no hold yet
//   - `undefined` as a value, opaque values, holes in an array; an array as the root; an array
//     inside a row; the order of the keys of a record; the order of the ops in one envelope
//   - a store written node by node: here every write sets the whole document
//   - a real clock: a stamp here is one count shared by all replicas
//   - the epoch floor an origin keeps for itself: no history here tells it from the epochs of the
//     live writes it cites
//   - which side wins at an equal stamp: no two writes share one

// ── values ──────────────────────────────────────────────────────────────────

type Leaf = string | number | boolean | null;
type Val = Leaf | Rec | readonly Val[];
interface Rec {
  readonly [key: string]: Val;
}
const ABSENT = Symbol('absent');
type Slot = Val | typeof ABSENT;

const isArr = (v: unknown): v is readonly Val[] => Array.isArray(v);
const isRec = (v: unknown): v is Rec =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const slot = (r: Rec, key: string): Slot =>
  Object.hasOwn(r, key) ? r[key] : ABSENT;

const same = (a: unknown, b: unknown): boolean => {
  if (Object.is(a, b)) return true;
  if (isArr(a) && isArr(b))
    return a.length === b.length && a.every((x, i) => same(x, b[i]));
  if (!isRec(a) || !isRec(b)) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((k) => Object.hasOwn(b, k) && same(a[k], b[k]))
  );
};

// ── the merges: stand-ins for `merge3`, `positional` and `keyedArray` ───────

type Merge = (ancestor: Slot, mine: Slot, theirs: Slot) => Slot;

const mergeFields: Merge = (ancestor, mine, theirs) => {
  if (same(mine, theirs) || same(mine, ancestor)) return theirs;
  if (same(theirs, ancestor)) return mine;
  if (!isRec(ancestor) || !isRec(mine) || !isRec(theirs)) return mine;
  const out: Record<string, Val> = {};
  for (const k of new Set([...Object.keys(mine), ...Object.keys(theirs)])) {
    const v = mergeFields(slot(ancestor, k), slot(mine, k), slot(theirs, k));
    if (v !== ABSENT) out[k] = v;
  }
  return out;
};

/** A changed slot holds what another slot held, and that other slot changed too. */
const moved = (from: readonly Val[], to: readonly Val[]): boolean =>
  to.some(
    (v, i) =>
      !same(v, from[i]) &&
      from.some((w, j) => j !== i && same(v, w) && !same(to[j], w)),
  );

const mergeSlots: Merge = (ancestor, mine, theirs) => {
  if (!isArr(ancestor) || !isArr(mine) || !isArr(theirs)) return mine;
  if (ancestor.length !== mine.length || ancestor.length !== theirs.length)
    return mine;
  if (moved(ancestor, mine) || moved(ancestor, theirs)) return mine;
  return mine.map((m, i) => mergeFields(ancestor[i], m, theirs[i]) as Val);
};

/** Which of `from` each of `list` is: equal ones first, then what is left in order; -1 for none. */
const paired = (from: readonly Val[], list: readonly Val[]): number[] => {
  const free = new Set(from.keys());
  const out = list.map((v) => {
    const hit = [...free].find((i) => same(from[i], v)) ?? -1;
    free.delete(hit);
    return hit;
  });
  const rest = [...free];
  return out.map((i) => (i < 0 ? (rest.shift() ?? -1) : i));
};

const mergeKeyed =
  (field: string): Merge =>
  (ancestor, mine, theirs) => {
    if (!isArr(mine) || !isArr(theirs)) return mine;
    const from = isArr(ancestor) ? ancestor : [];
    const id = (v: Val): unknown => (isRec(v) ? v[field] : undefined);
    const mineOf = new Map<number, number>();
    const theirsOf = new Map<number, number>();
    const partner = new Map<number, number>();
    for (const key of new Set([...from, ...mine, ...theirs].map(id))) {
      const at = (list: readonly Val[]) =>
        list.flatMap((v, i) => (id(v) === key ? [i] : []));
      const [fs, ms, ts] = [at(from), at(mine), at(theirs)];
      const olds = fs.map((i) => from[i]);
      paired(
        olds,
        ms.map((i) => mine[i]),
      ).forEach((p, k) => mineOf.set(ms[k], p < 0 ? -1 : fs[p]));
      paired(
        olds,
        ts.map((i) => theirs[i]),
      ).forEach((p, k) => theirsOf.set(ts[k], p < 0 ? -1 : fs[p]));
      const newMine = ms.filter((i) => mineOf.get(i) === -1);
      const newTheirs = ts.filter((i) => theirsOf.get(i) === -1);
      paired(
        newTheirs.map((i) => theirs[i]),
        newMine.map((i) => mine[i]),
      ).forEach((p, k) => p >= 0 && partner.set(newMine[k], newTheirs[p]));
    }
    const theirsAt = new Map(
      [...theirsOf].flatMap(([t, a]) => (a < 0 ? [] : [[a, t] as const])),
    );
    const out: Val[] = [];
    mine.forEach((v, m) => {
      const a = mineOf.get(m) as number;
      const t = a < 0 ? partner.get(m) : theirsAt.get(a);
      if (t !== undefined)
        out.push(a < 0 ? v : (mergeFields(from[a], v, theirs[t]) as Val));
      else if (a < 0 || !same(v, from[a])) out.push(v);
    });
    const kept = new Set(mineOf.values());
    const met = new Set(partner.values());
    theirs.forEach((v, t) => {
      const a = theirsOf.get(t) as number;
      if (a < 0 ? !met.has(t) : !kept.has(a) && !same(v, from[a])) out.push(v);
    });
    return out;
  };

/** What the author of a write had observed, as the model has it. */
type Cond = {
  readonly at: number;
  readonly seen: ReadonlyMap<string, number>;
  readonly epoch: number;
  readonly bump: boolean;
};

// ── the registers ───────────────────────────────────────────────────────────

/** The key field of each array that has one, by the array's path. */
type Keys = Readonly<Record<string, string>>;
type Dot = { readonly o: string; readonly s: number };
type Sib = Dot & {
  readonly kind: 'set' | 'delete' | 'clear';
  readonly value: Slot;
  readonly prev: Slot;
  readonly epoch: number;
};
type Reg = {
  readonly path: readonly string[];
  readonly sibs: Map<string, Sib>;
  readonly water: Map<string, number>;
};
type Op = {
  readonly kind: 'set' | 'delete' | 'clear';
  readonly path: readonly string[];
  readonly next: Slot;
  readonly prev: Slot;
  readonly cites: readonly Dot[];
  readonly epoch: number;
};
type RawOp = Pick<Op, 'kind' | 'path' | 'next' | 'prev'>;
type Env = Dot & { readonly version: number; readonly ops: readonly Op[] };

const stronger = (a: Sib, b: Sib): number =>
  b.epoch - a.epoch ||
  Number(a.kind === 'clear') - Number(b.kind === 'clear') ||
  b.s - a.s ||
  (a.o < b.o ? 1 : -1);

/** The difference of two documents as ops: records key by key, an array as one value. */
const opsOf = (a: Slot, b: Slot, path: readonly string[] = []): RawOp[] => {
  if (same(a, b)) return [];
  if (isRec(a) && isRec(b))
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((k) =>
      opsOf(slot(a, k), slot(b, k), [...path, k]),
    );
  return [{ kind: b === ABSENT ? 'delete' : 'set', path, next: b, prev: a }];
};

const starts = (path: readonly string[], head: readonly string[]): boolean =>
  head.length <= path.length && head.every((k, i) => k === path[i]);

class Registers {
  regs = new Map<string, Reg>();
  /** The highest stamp taken of each origin. */
  readonly applied = new Map<string, number>();
  readonly floors = new Map<string, number>();
  constructor(
    readonly origin: string,
    readonly keys: Keys,
  ) {}

  reg(path: readonly string[]): Reg {
    const key = path.join('.');
    let reg = this.regs.get(key);
    if (!reg)
      this.regs.set(key, (reg = { path, sibs: new Map(), water: new Map() }));
    return reg;
  }

  live(path: readonly string[]): Sib[] {
    const reg = this.regs.get(path.join('.'));
    if (!reg) return [];
    return [...reg.sibs.values()]
      .filter((s) => s.s > (reg.water.get(s.o) ?? -1))
      .sort((a, b) => (a.o < b.o ? -1 : 1));
  }

  fold(path: readonly string[]): Sib | undefined {
    const [first, ...rest] = this.live(path).sort(stronger);
    if (!first || first.kind !== 'set') return first;
    const field = this.keys[path.join('.')];
    const merge =
      field !== undefined
        ? mergeKeyed(field)
        : isArr(first.value)
          ? mergeSlots
          : undefined;
    if (!merge) return first;
    const value = rest
      .filter((s) => s.kind === 'set' && s.epoch === first.epoch)
      .reduce((acc, s) => merge(s.prev, acc, s.value), first.value);
    return { ...first, value };
  }

  below(path: readonly string[]): Reg[] {
    return [...this.regs.values()]
      .filter((r) => r.path.length > path.length && starts(r.path, path))
      .sort(
        (a, b) =>
          a.path.length - b.path.length ||
          (a.path.join('.') < b.path.join('.') ? -1 : 1),
      );
  }

  /** The document the registers fold to: each fold written over the ones above it. */
  document(): Rec {
    let tree = (this.fold([])?.value ?? {}) as Rec;
    for (const { path } of this.below([])) {
      const f = this.fold(path);
      if (!f || f.kind === 'clear' || !this.lands(path)) continue;
      tree = graft(tree, path, f.kind === 'set' ? f.value : ABSENT);
    }
    return tree;
  }

  /** Every write above holds a record on the way to the next one. */
  private lands(path: readonly string[]): boolean {
    let holder: { path: readonly string[]; value: Slot } | undefined;
    for (let n = 0; n <= path.length; n++) {
      const at = path.slice(0, n);
      const f = this.fold(at);
      if (n < path.length && (!f || f.kind === 'clear')) continue;
      if (holder) {
        let v = holder.value;
        for (const k of at.slice(holder.path.length, -1))
          v = isRec(v) ? slot(v, k) : ABSENT;
        if (!isRec(v)) return false;
      }
      if (f) holder = { path: at, value: f.kind === 'set' ? f.value : ABSENT };
    }
    return true;
  }

  /** `seen` says for an op what its author had observed; without it every live write is cited. */
  stamp(
    ops: readonly RawOp[],
    seen: (path: readonly string[]) => Cond | undefined,
  ): Op[] {
    const out: Op[] = [];
    const done = new Set(ops.map((op) => op.path.join('.')));
    const one = (
      op: RawOp,
      cond: Cond | undefined,
      epoch: number,
    ): Op | undefined => {
      const cites = this.live(op.path).filter(
        (s) => !cond || s.s <= (cond.seen.get(s.o) ?? -1),
      );
      if (op.kind === 'clear' && !cites.length) return undefined;
      return {
        ...op,
        cites: cites.map(({ o, s }) => ({ o, s })),
        epoch:
          Math.max(
            this.floors.get(op.path.join('.')) ?? 0,
            epoch,
            ...cites.map((s) => s.epoch),
          ) + Number(cond?.bump ?? false),
      };
    };
    for (const op of ops) {
      const cond = seen(op.path);
      out.push(one(op, cond, cond?.epoch ?? 0) as Op);
      for (const { path } of this.below(op.path)) {
        if (done.has(path.join('.')) || this.fold(path)?.kind === 'clear')
          continue;
        const clear = one(
          { kind: 'clear', path, next: ABSENT, prev: ABSENT },
          cond,
          0,
        );
        if (!clear) continue;
        done.add(path.join('.'));
        out.push(clear);
      }
    }
    return out;
  }

  take(env: Env): void {
    this.applied.set(env.o, Math.max(this.applied.get(env.o) ?? -1, env.s));
    for (const op of env.ops) {
      const reg = this.reg(op.path);
      for (const c of op.cites)
        if (c.o !== env.o || c.s !== env.s)
          reg.water.set(c.o, Math.max(reg.water.get(c.o) ?? -1, c.s));
      if ((reg.sibs.get(env.o)?.s ?? -1) < env.s)
        reg.sibs.set(env.o, {
          o: env.o,
          s: env.s,
          kind: op.kind,
          value: op.next,
          prev: op.kind === 'set' ? op.prev : ABSENT,
          epoch: op.epoch,
        });
      const key = op.path.join('.');
      if (env.o === this.origin && op.epoch)
        this.floors.set(key, Math.max(this.floors.get(key) ?? 0, op.epoch));
    }
  }

  load(from: Registers): void {
    this.regs = new Map(
      [...from.regs].map(([k, r]) => [
        k,
        { path: r.path, sibs: new Map(r.sibs), water: new Map(r.water) },
      ]),
    );
    const observe = (o: string, s: number) =>
      this.applied.set(o, Math.max(this.applied.get(o) ?? -1, s));
    for (const r of this.regs.values()) {
      r.sibs.forEach((s) => observe(s.o, s.s));
      r.water.forEach((s, o) => observe(o, s));
    }
  }
}

const graft = (node: Rec, path: readonly string[], v: Slot): Rec => {
  const [k, ...rest] = path;
  const old = slot(node, k);
  if (rest.length) {
    if (old !== ABSENT && !isRec(old)) return node;
    return { ...node, [k]: graft(old === ABSENT ? {} : old, rest, v) };
  }
  if (v !== ABSENT) return { ...node, [k]: v };
  const { [k]: _gone, ...others } = node;
  return others;
};

// ── the merges ──────────────────────────────────────────────────────────────

const random = (seed: number) => (): number => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const picker =
  (r: () => number) =>
  <T>(xs: readonly T[]): T =>
    xs[Math.floor(r() * xs.length)];

const ctx = { path: ['rows'] } as unknown as MergeContext;
const byId = keyedArray((v) => (isRec(v) ? v['id'] : undefined));
const PAIRS = [
  ['merge3', mergeFields, merge3],
  ['positional', mergeSlots, positional],
  ['keyedArray', mergeKeyed('id'), byId],
] as const;

type Triple = readonly [Val, Val, Val];
/** The first triples where a stand-in and the real merge differ. */
const apart = (triples: Iterable<Triple>): { n: number; differ: string[] } => {
  const differ: string[] = [];
  let n = 0;
  for (const [ancestor, mine, theirs] of triples) {
    n++;
    for (const [name, standIn, real] of PAIRS) {
      const [a, b] = [
        standIn(ancestor, mine, theirs),
        real(ancestor, mine, theirs, ctx),
      ];
      if (!same(a, b) && differ.length < 5)
        differ.push(
          `${name} ${JSON.stringify([ancestor, mine, theirs])}: ${JSON.stringify([a, b])}`,
        );
    }
  }
  return { n, differ };
};

/** Every list of up to `n` of the given values. */
const lists = (of: readonly Val[], n: number): Val[][] => {
  const shorter = n ? lists(of, n - 1) : [];
  const longest = shorter.filter((l) => l.length === n - 1);
  return n
    ? [...shorter, ...longest.flatMap((l) => of.map((v) => [...l, v]))]
    : [[]];
};
function* triples(of: readonly Val[]): Generator<Triple> {
  for (const a of of) for (const m of of) for (const t of of) yield [a, m, t];
}

describe('the merges give what the real ones give', () => {
  it('every triple of lists of up to two rows, a key twice and none included', () => {
    const rows: Val[] = [
      { id: 1, t: 'a' },
      { id: 1, t: 'b' },
      { id: 2, t: 'a' },
      { t: 'a' },
    ];
    expect(apart(triples(lists(rows, 2)))).toEqual({ n: 21 ** 3, differ: [] });
  });
  it('every triple of lists of up to three leaves', () => {
    expect(apart(triples(lists([1, 2], 3)))).toEqual({
      n: 15 ** 3,
      differ: [],
    });
  });
  it('every triple of small records, leaves and lists', () => {
    const of: Val[] = [
      ...[
        1,
        null,
        'a',
        {},
        { a: 1 },
        { a: 2 },
        { b: 1 },
        { a: 1, b: 1 },
        { a: 2, b: 1 },
      ],
      ...[
        { a: {} },
        { a: { b: 1 } },
        { a: { b: 2 }, b: 1 },
        { a: [1] },
        { a: [2] },
      ],
      ...[[], [1], [{ id: 1 }], [{ id: 1, t: 'a' }], [{ id: 1, t: 'b' }, 1]],
    ];
    expect(apart(triples(of))).toEqual({ n: of.length ** 3, differ: [] });
  });

  it('60,000 random triples of longer lists, the sides made from the ancestor', () => {
    const make = (seed: number): Triple => {
      const r = random(seed);
      const pick = picker(r);
      const row = (): Val => {
        const x = r();
        if (x < 0.05) return pick<Val>([1, 'a', null, []]);
        const more: Rec =
          r() < 0.3 ? { u: pick([{ k: 1 }, { k: 2 }, [1], 'z']) } : {};
        const body = { t: pick(['a', 'b', 'c']), ...more };
        return x < 0.15 ? body : { id: pick([1, 2, 3, 4]), ...body };
      };
      const list = () => Array.from({ length: Math.floor(r() * 5) }, row);
      const from = list();
      const side = (): Val => {
        if (r() < 0.03) return pick<Val>([1, { a: 1 }, null]);
        if (r() < 0.05) return list();
        const out: Val[] = structuredClone(from) as Val[];
        for (let i = Math.floor(r() * 4); i > 0; i--) {
          const at = Math.floor(r() * (out.length + 1));
          const x = r();
          const v = out[at];
          if (x < 0.5 && isRec(v))
            out[at] = { ...v, [pick(['t', 'u'])]: pick(['a', 'b', 'z']) };
          else if (x < 0.65) out.splice(at, 1);
          else if (x < 0.8) out.splice(at, 0, row());
          else
            out.splice(at, 0, ...out.splice(Math.floor(r() * out.length), 1));
        }
        return out;
      };
      return [r() < 0.03 ? 1 : from, side(), side()];
    };
    const some = Array.from({ length: 60_000 }, (_, i) => make(i));
    expect(apart(some)).toEqual({ n: 60_000, differ: [] });
  });
});

// ── the registers ───────────────────────────────────────────────────────────

/** The model's replica as it is with no transaction. */
class Plain {
  readonly regs: Registers;
  readonly numbers = new Map<string, number>();
  readonly sent: Env[] = [];
  pending: Rec | undefined;
  settled: Rec;
  constructor(
    readonly origin: string,
    keys: Keys,
    readonly clock: { stamp: number },
    start: Env,
  ) {
    this.regs = new Registers(origin, keys);
    this.regs.take(start);
    this.numbers.set(start.o, start.version);
    this.settled = this.regs.document();
  }
  shown(): Rec {
    return this.pending ?? this.settled;
  }
  write(doc: Rec, bump: boolean): void {
    if (bump) this.flush();
    this.pending = doc;
    if (bump) this.flush(true);
  }
  flush(bump = false): void {
    const next = this.pending;
    this.pending = undefined;
    const ops = next ? opsOf(this.settled, next) : [];
    if (!ops.length) return;
    const version = (this.numbers.get(this.origin) ?? 0) + 1;
    const cond = bump
      ? { at: 0, seen: new Map(this.regs.applied), epoch: 0, bump }
      : undefined;
    const stamped = this.regs.stamp(ops, () => cond);
    const env = {
      o: this.origin,
      s: ++this.clock.stamp,
      version,
      ops: stamped,
    };
    this.numbers.set(this.origin, version);
    this.regs.take(env);
    this.sent.push(env);
    this.settled = this.regs.document();
  }
  receive(env: Env): void {
    if (env.version <= (this.numbers.get(env.o) ?? 0)) return;
    this.flush();
    this.numbers.set(env.o, env.version);
    this.regs.take(env);
    this.settled = this.regs.document();
  }
  hydrate(from: Plain): void {
    from.flush();
    this.flush();
    this.regs.load(from.regs);
    const covered = from.numbers.get(this.origin) ?? 0;
    for (const env of this.sent) if (env.version > covered) this.regs.take(env);
    // the state that held the writes of others is gone, and so is the claim to have them
    for (const o of [...this.numbers.keys()])
      if (o !== this.origin) this.numbers.delete(o);
    for (const [o, n] of from.numbers)
      this.numbers.set(o, Math.max(this.numbers.get(o) ?? 0, n));
    this.settled = this.regs.document();
  }
}

/** What a write needs of the store. */
type Written = { set(doc: Rec): void };

/** The real replica beside it. */
const real = (
  origin: string,
  keyed: boolean,
  count: { p: number },
  start: Rec,
  isStamped: boolean,
) => {
  const doc = signal<Rec>(start);
  const s = toStore(doc, createStoreContext()) as unknown as Written;
  const y = opSync(s as never, {
    writer: origin,
    origin,
    clock: {
      next: (): Hlc => ({ p: ++count.p, l: 0 }),
      observe: () => undefined,
    },
    driver: (run) => {
      run();
      return { destroy: () => undefined };
    },
    policies: keyed ? [{ path: 'rows', merge: byId }] : [],
    folds: isStamped
      ? []
      : [{ path: 'rows', fold: byValues(keyed ? byId : positional) }],
  });
  const sent: OpEnvelope[] = [];
  y.subscribe((env) => sent.push(structuredClone(env)));
  return { doc, s, y, sent };
};

type Act =
  | {
      readonly t: 'write';
      readonly at: number;
      readonly to: (doc: Rec) => Rec;
      readonly bump: boolean;
      readonly said: string;
    }
  | { readonly t: 'tick'; readonly at: number }
  | {
      readonly t: 'take' | 'hydrate';
      readonly at: number;
      readonly from: number;
    };

const START: Rec = {
  x: 0,
  a: { b: 'b', c: { d: 'd' } },
  rows: [
    { id: 1, t: 'a' },
    { id: 2, t: 'b' },
    { id: 3, t: 'c' },
  ],
};
const NAMES = ['A', 'B', 'C'] as const;
const given = (v: unknown) => (v === undefined ? null : v);
/** The keys of every record in one order: which order they have is not compared. */
const sorted = (_: string, v: unknown): unknown =>
  isRec(v)
    ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
    : v;
const lined = (xs: readonly unknown[]): string[] =>
  xs.map((x) => JSON.stringify(x, sorted)).sort();

class Two {
  readonly count = { p: 0 };
  readonly clock = { stamp: 0 };
  readonly models: Plain[];
  readonly reals: ReturnType<typeof real>[];
  readonly passed = new Map<string, number>();

  constructor(
    readonly keyed: boolean,
    peers: number,
    start: Rec = START,
    isStamped = false,
  ) {
    const origin = real('0', keyed, this.count, start, isStamped);
    origin.y.seed();
    this.clock.stamp = this.count.p;
    const op = {
      kind: 'set',
      path: [],
      next: start,
      prev: ABSENT,
      cites: [],
      epoch: 0,
    } as const;
    const env: Env = { o: '0', s: this.count.p, version: 1, ops: [op] };
    const keys: Keys = keyed ? { rows: 'id' } : {};
    this.models = NAMES.slice(0, peers).map(
      (o) => new Plain(o, keys, this.clock, env),
    );
    this.reals = NAMES.slice(0, peers).map((o) => {
      const r = real(o, keyed, this.count, {}, isStamped);
      r.y.hydrate(origin.y.snapshot());
      return r;
    });
  }

  play(act: Act): void {
    const [m, r] = [this.models[act.at], this.reals[act.at]];
    switch (act.t) {
      case 'write': {
        const next = act.to(m.shown());
        m.write(next, act.bump);
        if (act.bump) r.y.override(() => r.s.set(structuredClone(next)));
        else r.s.set(structuredClone(next));
        return;
      }
      case 'tick':
        m.flush();
        r.y.flush();
        return;
      case 'hydrate':
        m.hydrate(this.models[act.from]);
        this.reals[act.from].y.flush();
        r.y.flush();
        r.y.hydrate(structuredClone(this.reals[act.from].y.snapshot()));
        return;
      case 'take': {
        const pair = `${act.from}${act.at}`;
        const n = this.passed.get(pair) ?? 0;
        if (n >= this.models[act.from].sent.length) return;
        this.passed.set(pair, n + 1);
        m.receive(this.models[act.from].sent[n]);
        r.y.receive(this.reals[act.from].sent[n]);
      }
    }
  }

  /** What differs between the model and the real replicas now. */
  differs(): string | undefined {
    for (const [i, m] of this.models.entries()) {
      const r = this.reals[i];
      if (!same(m.shown(), r.doc()))
        return `document of ${m.origin}: ${JSON.stringify([m.shown(), r.doc()])}`;
      for (const { path } of m.regs.regs.values()) {
        const mine = lined(
          m.regs
            .live(path)
            .map((s) => [
              s.o,
              s.s,
              s.kind,
              s.epoch,
              s.kind === 'set'
                ? [s.value, s.prev === ABSENT ? null : s.prev]
                : null,
            ]),
        );
        const its = lined(
          r.y
            .liveAt(path)
            .map((s) => [
              s.origin,
              s.hlc.p,
              s.kind,
              s.epoch,
              s.kind === 'set' ? [s.value, given(s.prev)] : null,
            ]),
        );
        if (!same(mine, its))
          return `live at ${path.join('.')} of ${m.origin}: ${mine} against ${its}`;
      }
      const mine = m.sent.map((e) => [
        e.s,
        lined(
          e.ops.map((o) => [
            o.path,
            o.kind,
            o.epoch,
            o.next === ABSENT ? null : o.next,
            o.prev === ABSENT ? null : o.prev,
            lined(o.cites.map((c) => [c.o, c.s])),
          ]),
        ),
      ]);
      const its = r.sent.map((e) => [
        e.hlc.p,
        lined(
          e.ops.map((o) => [
            o.path,
            o.kind,
            o.epoch,
            'next' in o ? given(o.next) : null,
            'prev' in o ? given(o.prev) : null,
            lined((o.cites ?? []).map((c) => [c.origin, c.hlc.p])),
          ]),
        ),
      ]);
      if (!same(mine as unknown, its as unknown))
        return `sent by ${m.origin}: ${JSON.stringify(mine.at(-1))} against ${JSON.stringify(its.at(-1))}`;
    }
    return undefined;
  }

  /** Everything is delivered. */
  deliver(): this {
    for (let again = 0; again < 3; again++)
      for (const from of this.models.keys()) {
        this.play({ t: 'tick', at: from });
        for (const at of this.models.keys())
          if (at !== from)
            for (let n = this.models[from].sent.length; n > 0; n--)
              this.play({ t: 'take', at, from });
      }
    return this;
  }
}

type Rewrite = readonly [string, (doc: Rec) => Rec];
const onRows = (doc: Rec, to: (rows: readonly Rec[]) => readonly Val[]): Rec =>
  isArr(slot(doc, 'rows'))
    ? { ...doc, rows: to(doc['rows'] as readonly Rec[]) }
    : doc;
const cell = (id: number, f: string, v: Val): Rewrite => [
  `row ${id}.${f} = ${v}`,
  (d) =>
    onRows(d, (rows) =>
      rows.map((r) => (r['id'] === id ? { ...r, [f]: v } : r)),
    ),
];
const put = (path: string, v: Slot): Rewrite => [
  v === ABSENT ? `delete ${path}` : `${path} = ${JSON.stringify(v)}`,
  (d) => graft(d, path.split('.'), v),
];

const said = (a: Act): string =>
  a.t === 'write'
    ? `${NAMES[a.at]}${a.bump ? ' bump' : ''} ${a.said}`
    : `${NAMES[a.at]} ${a.t}s${'from' in a ? ` from ${NAMES[a.from]}` : ''}`;

/** Plays a history act by act; what differs first, with the acts up to there. */
const differsIn = (
  acts: readonly Act[],
  keyed: boolean,
  peers: number,
): string | undefined => {
  const two = new Two(keyed, peers);
  for (const [i, act] of acts.entries()) {
    two.play(act);
    const d = two.differs();
    if (d)
      return `${acts
        .slice(0, i + 1)
        .map(said)
        .join('; ')} -> ${d}`;
  }
  const d = two.deliver().differs();
  return d && `${acts.map(said).join('; ')}; all delivered -> ${d}`;
};

/** With `few`, all writes are in one record: written in a field, taken out and put there whole. */
const generate = (seed: number, peers: number, few = false): Act[] => {
  const r = random(seed);
  const pick = picker(r);
  const who = Array.from({ length: peers }, (_, i) => i);
  return Array.from({ length: 4 + Math.floor(r() * 12) }, (_, i): Act => {
    const at = pick(who);
    const from = pick(who.filter((o) => o !== at));
    const x = r();
    if (x < 0.35) return { t: 'take', at, from };
    if (x < (few ? 0.55 : 0.42)) return { t: 'tick', at };
    if (x < (few ? 0.58 : 0.47)) return { t: 'hydrate', at, from };
    const v = r() < 0.2 ? 'same' : `v${i}`;
    const id = pick([1, 2, 3, 4]);
    const inOne = [
      put('a.b', v),
      put('a.b', v),
      put('a', { b: v }),
      put('a', ABSENT),
    ];
    const everywhere: Rewrite[] = [
      put('x', v),
      put('a.b', v),
      put('a.c.d', v),
      put('a.c', { d: v }),
      put('a', { b: v, n: 1 }),
      put('a', v),
      put('a', ABSENT),
      put('a.c', ABSENT),
      put('n.m', v),
      put('n', ABSENT),
      put('rows', ABSENT),
      put('rows', [{ id: 9, t: v }]),
      cell(id, 't', v),
      cell(id, 't', v),
      cell(id, 'u', v),
      [`put in ${id}`, (d) => onRows(d, (rows) => [...rows, { id, t: v }])],
      [
        `put in ${id} first`,
        (d) => onRows(d, (rows) => [{ id, t: v }, ...rows]),
      ],
      [
        `take out ${id}`,
        (d) => onRows(d, (rows) => rows.filter((o) => o['id'] !== id)),
      ],
      ['turn', (d) => onRows(d, (rows) => [...rows].reverse())],
      ['x and row 1', (d) => cell(1, 't', v)[1]({ ...d, x: v })],
    ];
    const [what, to] = pick(few ? inOne : everywhere);
    return { t: 'write', at, to, said: what, bump: r() < 0.1 };
  });
};

describe('the registers do what the real replica does, with no transaction', () => {
  it('every history of four acts over a record, a leaf in it and an array', () => {
    const write = (at: number, [what, to]: Rewrite): Act => ({
      t: 'write',
      at,
      to,
      said: what,
      bump: false,
    });
    const acts: Act[] = [
      write(0, put('a.b', 'A')),
      write(0, put('a', ABSENT)),
      write(0, put('a', { b: 'A2' })),
      write(0, cell(1, 't', 'A')),
      write(1, put('a.b', 'B')),
      write(1, put('a', ABSENT)),
      write(1, cell(1, 't', 'B')),
      write(1, [
        'take out 1',
        (d) => onRows(d, (rows) => rows.filter((r) => r['id'] !== 1)),
      ]),
      { t: 'take', at: 0, from: 1 },
      { t: 'take', at: 1, from: 0 },
    ];
    const differ: string[] = [];
    for (const a of acts)
      for (const b of acts)
        for (const c of acts)
          for (const d of acts) {
            if (differ.length > 3) break;
            const found = differsIn([a, b, c, d], true, 2);
            if (found) differ.push(found);
          }
    expect(differ).toEqual([]);
  });

  for (const peers of [2, 3])
    for (const keyed of [true, false])
      it(`2,500 random histories, ${peers} replicas, ${keyed ? 'a key' : 'no key'}`, () => {
        const differ: string[] = [];
        for (let i = 0; i < 2500 && differ.length < 4; i++) {
          const found = differsIn(
            generate(peers * 1e6 + i, peers),
            keyed,
            peers,
          );
          if (found) differ.push(found);
        }
        expect(differ).toEqual([]);
      });
});

describe('the same over one record written, taken out and put back', () => {
  for (const peers of [2, 3])
    it(`4,000 random histories, ${peers} replicas`, () => {
      const differ: string[] = [];
      for (let i = 0; i < 4000 && differ.length < 4; i++) {
        const found = differsIn(
          generate(peers * 1e7 + i, peers, true),
          false,
          peers,
        );
        if (found) differ.push(found);
      }
      expect(differ).toEqual([]);
    });
});

describe('what a fold of the values alone loses, and the stamps keep', () => {
  const write = (at: number, [what, to]: Rewrite): Act => ({
    t: 'write',
    at,
    to,
    said: what,
    bump: false,
  });
  const rows = (two: Two) => two.reals.map((r) => r.doc()['rows']);

  it.each([
    ['is lost by the values alone', false],
    ['stays by the stamps', true],
  ])(
    'two own writes of one array beside a write that saw neither: the first %s',
    (_, isStamped) => {
      for (const keyed of [true, false]) {
        const two = new Two(keyed, 2, START, isStamped);
        two.play(write(0, cell(2, 'done', 1)));
        two.play({ t: 'tick', at: 0 });
        two.play(write(0, cell(1, 't', 'A')));
        two.play({ t: 'tick', at: 0 });
        two.play(write(1, cell(3, 't', 'C')));
        two.deliver();
        const end = [
          { id: 1, t: 'A' },
          { id: 2, t: 'b', ...(isStamped && { done: 1 }) },
          { id: 3, t: 'C' },
        ];
        expect(rows(two)).toEqual([end, end]);
        if (!isStamped) expect(two.differs()).toBeUndefined();
      }
    },
  );

  it.each([
    ['is lost the same way', false],
    ['stays by the stamps', true],
  ])(
    'a write that another replica wrote on, beside a third that saw neither, %s',
    (_, isStamped) => {
      const two = new Two(true, 3, START, isStamped);
      two.play(write(2, cell(1, 't', 'C')));
      two.play({ t: 'tick', at: 2 });
      two.play({ t: 'take', at: 0, from: 2 });
      two.play(write(0, cell(2, 't', 'A')));
      two.play({ t: 'tick', at: 0 });
      two.play(write(1, cell(3, 't', 'B')));
      two.deliver();
      const end = [
        { id: 1, t: isStamped ? 'C' : 'a' },
        { id: 2, t: 'A' },
        { id: 3, t: 'B' },
      ];
      expect(rows(two)).toEqual([end, end, end]);
      if (!isStamped) expect(two.differs()).toBeUndefined();
    },
  );
});
