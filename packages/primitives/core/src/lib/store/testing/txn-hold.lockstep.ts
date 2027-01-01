import {
  type LostPath,
  type Publishing,
  type Seen,
  TxnHold,
  type Views,
} from '../txn-hold';
import {
  ABSENT,
  type Act,
  Clock,
  type Cond,
  type Env,
  generate,
  type Keys,
  type Kinds,
  opsOf,
  type Rec,
  Registers,
  Replica,
  RULES,
  type Rules,
  said,
  type Setup,
  shrunk,
  START,
  type Val,
  type Who,
  type Write,
  written,
  type Wrote,
} from './txn-hold.model';

// The replica of `txn-hold.model.ts` and one built on `TxnHold`, run over the same histories. Both
// stand on the registers of the model, so whatever differs is the hold.

type View = Cond & {
  /** Of a scope under a frontier: the own writes, which are seen all the same. */
  readonly own?: number;
};
type Frontier = { readonly view: View; readonly hidden: Seen<View> };
type LostName = {
  readonly made: number;
  readonly at: readonly string[];
  readonly why: string;
};

export class HoldReplica {
  readonly regs: Registers;
  readonly numbers = new Map<string, number>();
  readonly open = new Set<number>();
  readonly sent: { readonly env: Env }[] = [];
  readonly told: LostName[] = [];
  readonly hold: TxnHold<View>;
  destroyed = false;
  private base: Rec;
  private pending: Rec | undefined;
  private readonly acts = new Map<number, number>();

  constructor(
    readonly origin: string,
    readonly keys: Keys,
    readonly clock: Clock,
    start: Env,
  ) {
    this.regs = new Registers(origin, keys);
    this.regs.take(start);
    this.numbers.set(start.o, start.version);
    this.base = this.regs.document();
    const identities = new Map(
      Object.entries(keys).map(([path, field]) => [
        path,
        (v: unknown) => (v as Rec)[field],
      ]),
    );
    this.hold = new TxnHold<View>(this.base, {
      views: this.views,
      identityAt: (path) => identities.get(path.join('.')),
      publish: (p) => this.publish(p),
    });
  }

  private readonly views: Views<View> = {
    limit: (view, until) => {
      if (until.at >= view.at) return view;
      const seen = new Map(until.seen);
      if (view.own !== undefined) seen.set(this.origin, view.own);
      return { ...view, at: until.at, seen };
    },
    joined: (a, b) => ({
      ...(b.at < a.at ? b : a),
      epoch: Math.max(a.epoch, b.epoch),
      bump: a.bump || b.bump,
    }),
    made: (view, path) => ({
      ...view,
      epoch: Math.max(
        0,
        ...this.regs
          .live(path)
          .filter((s) => s.s <= (view.seen.get(s.o) ?? -1))
          .map((s) => s.epoch),
      ),
    }),
  };

  private now(bump = false, frontier?: View): View {
    const seen = new Map(this.regs.applied);
    if (!frontier)
      return { at: ++this.clock.time, seen, epoch: 0, bump, own: undefined };
    const own = seen.get(this.origin);
    const then = new Map(frontier.seen);
    if (own !== undefined) then.set(this.origin, own);
    return { at: frontier.at, seen: then, epoch: 0, bump, own };
  }
  private publish({ base, viewAt }: Publishing<View>): unknown {
    const ops = opsOf(this.base, base as Rec);
    if (!ops.length) return (this.base = base as Rec);
    const sent = this.regs.applied.get(this.origin);
    this.send(ops, (path) => {
      const one = viewAt(path);
      return sent === undefined
        ? one
        : { ...one, seen: new Map(one.seen).set(this.origin, sent) };
    });
    return this.base;
  }
  private send(
    ops: ReturnType<typeof opsOf>,
    seen: (path: readonly string[]) => Cond | undefined,
  ): void {
    const version = (this.numbers.get(this.origin) ?? 0) + 1;
    const stamped = this.regs.stamp(ops, seen);
    const env = {
      o: this.origin,
      s: ++this.clock.stamp,
      version,
      ops: stamped,
    };
    this.numbers.set(this.origin, version);
    this.regs.take(env);
    this.sent.push({ env });
    this.base = this.regs.document();
  }

  shown(): Rec {
    return this.pending ?? (this.hold.shown() as Rec);
  }
  settled(): Rec {
    return this.base;
  }
  /** Whether what is shown is a plain write not taken up yet. */
  pendingOnly(): boolean {
    return this.pending !== undefined;
  }
  behind(): boolean {
    return this.hold.behind();
  }
  holding(): boolean {
    return this.hold.holding();
  }
  write(
    txn: number | null,
    made: number,
    change: (doc: Rec) => Wrote | undefined,
    scope: { bump?: boolean; frontier?: Frontier } = {},
  ): void {
    this.hold.settle();
    const scoped = scope.bump || scope.frontier;
    if (scoped) this.flush();
    const wrote = change(this.shown());
    if (txn === null && this.hold.isEmpty()) {
      if (wrote) this.pending = wrote.doc;
      if (scoped) this.flush(scope);
      return;
    }
    if (!wrote) return;
    this.flush();
    if (txn !== null) this.open.add(txn);
    const n = this.hold.write({
      txn,
      doc: wrote.doc,
      path: wrote.path,
      view: this.now(scope.bump, scope.frontier?.view),
      hidden: scope.frontier?.hidden,
    });
    this.acts.set(n, made);
  }
  private flush(scope?: { bump?: boolean; frontier?: Frontier }): void {
    const next = this.pending;
    if (!next) return;
    this.pending = undefined;
    const ops = opsOf(this.base, next);
    if (!ops.length) {
      // written with what was there: the document holds the new objects all the same
      this.base = next;
      this.hold.rebase(next, this.now());
      return;
    }
    const cond = scope && this.now(scope.bump, scope.frontier?.view);
    this.send(ops, (path) => {
      const until = scope?.frontier?.hidden.at(path);
      return cond && until ? this.views.limit(cond, until) : cond;
    });
    this.hold.rebase(this.base, this.now());
  }
  tick(): void {
    this.hold.settle();
    this.flush();
  }
  endWell(txn: number): void {
    this.open.delete(txn);
    this.hold.endWell(txn);
  }
  abort(txn: number): void {
    this.open.delete(txn);
    this.hold.abort(txn);
  }
  receive(env: Env): void {
    if (env.version <= (this.numbers.get(env.o) ?? 0)) return;
    this.tick();
    const before = this.now();
    this.numbers.set(env.o, env.version);
    this.regs.take(env);
    this.moved(before);
  }
  private moved(before: View): void {
    this.base = this.regs.document();
    this.hold.rebase(this.base, before);
  }
  capturing(): Frontier {
    this.tick();
    return { view: this.now(), hidden: this.hold.hidden() };
  }
  hydrate(from: HoldReplica): void {
    from.tick();
    this.tick();
    const before = this.now();
    this.regs.load(from.regs);
    const covered = from.numbers.get(this.origin) ?? 0;
    for (const { env } of this.sent)
      if (env.version > covered) this.regs.take(env);
    for (const [o, n] of from.numbers)
      if (o !== this.origin || n > (this.numbers.get(o) ?? 0))
        this.numbers.set(o, n);
    for (const o of this.numbers.keys())
      if (o !== this.origin && !from.numbers.has(o)) this.numbers.delete(o);
    this.moved(before);
  }
  destroy(): void {
    this.hold.destroy();
    this.destroyed = true;
  }
  names(): readonly LostName[] {
    for (const l of this.hold.takeLost())
      this.told.push({
        made: this.acts.get(l.write) as number,
        at: [nameOf(l.path)],
        why: l.why,
      });
    return this.told;
  }
}
/** The model names the array alone for a row that no key tells. */
const nameOf = (path: LostPath): string => {
  const end = path.findIndex((s) => typeof s === 'number');
  return path
    .slice(0, end < 0 ? path.length : end)
    .map((s) => (typeof s === 'object' ? String(s.key) : s))
    .join('/');
};

type Either<F> = {
  readonly origin: string;
  readonly numbers: ReadonlyMap<string, number>;
  readonly sent: readonly { readonly env: Env }[];
  readonly destroyed: boolean;
  shown(): Rec;
  settled(): Rec;
  behind(): boolean;
  holding(): boolean;
  write(
    txn: number | null,
    made: number,
    change: (doc: Rec) => Wrote | undefined,
    scope?: { bump?: boolean; frontier?: F },
  ): void;
  endWell(txn: number): void;
  abort(txn: number): void;
  tick(): void;
  receive(env: Env): void;
  capturing(): F;
  hydrate(from: Either<F>): void;
  destroy(): void;
};

/** One history played on replicas of one kind. */
class Side<F> {
  readonly txns = new Map<number, 'open' | 'over'>();
  private readonly marks = new Map<string, F>();
  private readonly passed = new Map<string, number>();
  private made = 0;
  constructor(readonly all: readonly Either<F>[]) {}

  at(o: string): Either<F> {
    return this.all.find((r) => r.origin === o) as Either<F>;
  }
  play(act: Act): void {
    const r = this.at(act.at);
    if (r.destroyed && act.t !== 'take') return;
    if (act.t === 'write' && act.txn !== undefined)
      if ((this.txns.get(act.txn) ?? 'open') !== 'open') return;
    switch (act.t) {
      case 'write': {
        if (!act.now) r.tick();
        let wrote: Wrote | undefined;
        const n = this.made;
        r.write(
          act.txn ?? null,
          n,
          (doc) => {
            wrote = written(act.w)(doc);
            if (wrote) this.made++;
            return wrote;
          },
          {
            bump: act.bump,
            frontier: act.scoped ? this.marks.get(act.at) : undefined,
          },
        );
        if (wrote && act.txn !== undefined) this.txns.set(act.txn, 'open');
        break;
      }
      case 'end':
      case 'abort':
        if (this.txns.get(act.txn) !== 'open') return;
        this.txns.set(act.txn, 'over');
        if (act.t === 'end') r.endWell(act.txn);
        else r.abort(act.txn);
        break;
      case 'tick':
        r.tick();
        break;
      case 'mark':
        this.marks.set(act.at, r.capturing());
        break;
      case 'destroy':
        r.destroy();
        for (const t of this.txns.keys()) if (t < 10) this.txns.set(t, 'over');
        break;
      case 'take': {
        if (!act.now) r.tick();
        const pair = act.from + act.at;
        const next = this.at(act.from).sent[this.passed.get(pair) ?? 0];
        if (!next) return;
        this.passed.set(pair, (this.passed.get(pair) ?? 0) + 1);
        if (!r.destroyed) r.receive(next.env);
        break;
      }
      case 'hydrate':
        r.hydrate(this.at(act.from));
        for (const x of this.all) {
          const pair = x.origin + act.at;
          const known = r.numbers.get(x.origin) ?? 0;
          this.passed.set(pair, Math.min(this.passed.get(pair) ?? 0, known));
        }
    }
  }
}

const openOf = (s: Side<never>): number[] =>
  [...s.txns].filter(([, x]) => x === 'open').map(([t]) => t);

const canonical = (v: unknown): string => {
  if (Array.isArray(v)) return `[${v.map(canonical).join()}]`;
  if (typeof v === 'symbol') return 'absent';
  if (typeof v !== 'object' || v === null) return JSON.stringify(v) ?? 'none';
  return `{${Object.entries(v)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([k, x]) => `${k}:${canonical(x)}`)
    .join()}}`;
};
/** An envelope with its ops, and what each cites, in one order. */
const envOf = ({ ops, ...env }: Env): string =>
  canonical(env) +
  ops
    .map((op) =>
      canonical({ ...op, cites: op.cites.map((c) => `${c.o}${c.s}`).sort() }),
    )
    .sort()
    .join('\n');

/** Runs one history on both; what differed first, and after which act. */
export const lockstep = (
  acts: readonly Act[],
  setup: Setup,
  how: 'end' | 'abort' | 'mixed' = 'end',
  rules: Rules = RULES,
  counts: Map<string, number> = new Map(),
): string | undefined => {
  const start: Env = {
    o: '0',
    s: 0,
    version: 1,
    ops: [
      {
        kind: 'set',
        path: [],
        next: setup.start ?? START,
        prev: ABSENT,
        cites: [],
        epoch: 0,
      },
    ],
  };
  const keys: Keys = setup.keyed ? { rows: 'id' } : {};
  const names = (['A', 'B', 'C'] as const).slice(0, setup.peers ?? 2);
  const [one, two] = [new Clock(), new Clock()];
  const models = names.map((o) => new Replica(o, rules, keys, one, start));
  const holds = names.map((o) => new HoldReplica(o, keys, two, start));
  const model = new Side<Cond>(models as never);
  const hold = new Side<Frontier>(holds as never);
  const seen = new Map<string, number>();
  const cut = (at: string) =>
    setup.keyed ? at : at.replace(/^rows\/.*/, 'rows');
  const lost = (list: readonly LostName[]) =>
    list.map((l) => `${l.made} ${l.at.map(cut).sort().join()} ${l.why}`).sort();
  const compare = (): string | undefined => {
    for (const [i, m] of models.entries()) {
      const h = holds[i];
      const of = (what: string, a: string, b: string) =>
        a === b ? undefined : `${m.origin} ${what}\n  model ${a}\n  hold  ${b}`;
      const from = seen.get(m.origin) ?? 0;
      const n = Math.max(m.sent.length, h.sent.length);
      for (let k = from; k < n; k++) {
        const e = (r: { readonly sent: readonly { readonly env: Env }[] }) =>
          r.sent[k] ? envOf(r.sent[k].env) : 'nothing';
        const bad = of('sent', e(m), e(h));
        if (bad) return bad;
      }
      seen.set(m.origin, n);
      const flat = [...m.lost, ...m.unmade, ...m.dropped].flatMap((l) =>
        l.at.map((at) => ({ ...l, at: [at] })),
      );
      const bad =
        of('shown', canonical(m.shown()), canonical(h.shown())) ??
        of('settled', canonical(m.settled()), canonical(h.settled())) ??
        of('holding', String(m.holding()), String(h.holding())) ??
        of('behind', String(m.behind()), String(h.behind())) ??
        of('lost', lost(flat).join('; '), lost(h.names()).join('; '));
      if (bad) return bad;
      if (h.hold.isEmpty() && !h.pendingOnly() && h.shown() !== h.settled())
        return `${m.origin} shows another object with nothing held`;
      if (m.held.length) counts.set('held', (counts.get('held') ?? 0) + 1);
      if (m.held.some((c) => c.rides))
        counts.set('waits', (counts.get('waits') ?? 0) + 1);
    }
    return undefined;
  };
  let n = 0;
  const play = (act: Act): string | undefined => {
    n++;
    try {
      model.play(act);
      hold.play(act);
    } catch (e) {
      return `act ${n} ${act.t}: ${(e as Error).stack}`;
    }
    const bad = compare();
    return bad && `act ${n} ${act.t}: ${bad}`;
  };
  for (const act of acts) {
    const bad = play(act);
    if (bad) return bad;
  }
  for (const [i, txn] of openOf(model as never).entries()) {
    const at: Who = txn > 10 ? 'B' : 'A';
    const t = how === 'mixed' ? (i % 2 ? 'end' : 'abort') : how;
    const bad = play({ t, at, txn });
    if (bad) return bad;
  }
  for (let again = 0; again < 3; again++)
    for (const x of names)
      for (const y of names)
        while (x !== y) {
          const bad = play({ t: 'tick', at: x });
          if (bad) return bad;
          const had = model.at(x).sent.length;
          const left = (model as never as { passed: Map<string, number> })
            .passed;
          if ((left.get(x + y) ?? 0) >= had) break;
          const worse = play({ t: 'take', at: y, from: x });
          if (worse) return worse;
        }
  counts.set(
    'lost',
    (counts.get('lost') ?? 0) +
      Number(models.some((m) => m.lost.length + m.dropped.length)),
  );
  return undefined;
};

/** Runs `n` histories of a kind, each ended in three ways: the shortest of the first that differs. */
export const differing = (
  k: Kinds,
  n: number,
  seed: number,
): { readonly found: string; readonly counts: ReadonlyMap<string, number> } => {
  const counts = new Map<string, number>();
  for (let i = 0; i < n; i++)
    for (const how of ['end', 'mixed', 'abort'] as const) {
      const acts = generate(k, seed * 1e6 + i);
      const run = (h: readonly Act[]) => lockstep(h, k.setup, how);
      if (!lockstep(acts, k.setup, how, RULES, counts)) continue;
      const short = shrunk(acts, (h) => run(h) !== undefined);
      return { found: `${how}: ${said(short)}\n${run(short)}`, counts };
    }
  return { found: '', counts };
};

const by =
  (at: Who, txn?: number) =>
  (w: Write, more: { readonly bump?: boolean } = {}): Act => ({
    t: 'write',
    at,
    w,
    txn,
    ...more,
  });
const set = (p: string, v: Val): Write => ({ w: 'set', p, v });
const cell = (id: string, f: string, v: Val): Write => ({
  w: 'cell',
  id,
  f,
  v,
});
const push = (id: string): Write => ({ w: 'push', id, v: `row ${id}` });
const [plain, one, two, three] = [by('A'), by('A', 1), by('A', 2), by('A', 3)];
const peer = by('B');
const end = (txn: number): Act => ({ t: 'end', at: 'A', txn });
const taken: Act = { t: 'take', at: 'A', from: 'B' };
const rows = (to: (rows: readonly Rec[]) => readonly Val[]): Write => ({
  w: 'do',
  path: ['rows'],
  to: (doc) => ({ ...doc, rows: to(doc['rows'] as readonly Rec[]) }),
});

/** Histories the random ones seldom reach. */
export const PINS: Readonly<Record<string, readonly Act[]>> = {
  'a row put in under a key is not taken out by a row that gets that key back':
    [
      two({ w: 'cell-whole', id: '1', f: 'id', v: '5', m: 'x' }),
      one({ w: 'first', id: '1', v: 'new' }),
      two(cell('5', 'id', '1')),
      end(2),
      end(1),
    ],
  'an older value is not sent over a newer one under the name it was given': [
    two(set('a.c', 'old')),
    one({ w: 'rename', p: 'a.c', to: 'b' }),
    two(set('a.b', 'new')),
  ],
  'what got a third name before its second one was written over is not moved': [
    two(set('a.c', 'old')),
    one({ w: 'rename', p: 'a.c', to: 'b' }),
    one({ w: 'rename', p: 'a.b', to: 'c' }),
    two(set('a.b', 'new')),
  ],
  'a row put in where a record was in place of the list': [
    three(set('rows', { k: 1 })),
    three(set('rows', { k: 2 })),
    two(set('rows', [])),
    plain(push('9')),
  ],
  'a row put in beside another one of its key ends nothing in that': [
    one(cell('1', 'id', '2')),
    two(cell('2', 'id', '5')),
    plain(cell('5', 't', 'x')),
    two(cell('5', 'id', '2')),
    one(push('5')),
    plain(cell('2', 'id', '5')),
  ],
  'a value that lacks the way to a later saved write takes the write alone': [
    one(set('x', { k: 1 })),
    peer(set('x', { n: { m: 0 } })),
    two(set('x.n', {})),
    three(set('x.n.m', 2)),
    taken,
    end(3),
  ],
  'a leaf on the way is not named where its transaction has put a record there since':
    [
      one(set('x', { n: 1 })),
      one(set('x.n', { q: 1 })),
      peer(set('x', { n: { m: 0 } })),
      taken,
      three(set('x.n.m', 2)),
      end(3),
      end(1),
    ],
  'a row taken out and put in again keeps its place under a later write in it':
    [one({ w: 'cut', id: '1' }), one(push('1')), plain(cell('1', 't', 'x'))],
  'a change in a row whose putting in was dropped, over an older removal, was seen':
    [
      two({ w: 'cut', id: '1' }),
      one(push('1')),
      three(cell('1', 't', 'c')),
      { t: 'abort', at: 'A', txn: 1 },
      plain(push('1')),
    ],
  'a removal of what another one still holds is named': [
    one(set('z', {})),
    two(set('z.p', {})),
    one(set('z.p.q', 1)),
    two(set('z.p', {})),
    end(2),
  ],
  'what another one holds in a record that is replaced shows in the next one': [
    one(set('z', { p: {} })),
    two(set('z.p.q', 1)),
    one(set('z', 5)),
    one(set('z', { p: {} })),
  ],
  'a plain write goes out once the transaction it waits for holds nothing': [
    one(push('n1')),
    plain(
      rows((list) => [
        ...list.map((r) => (r['id'] === 'n1' ? { ...r, u: 1 } : r)),
        { id: 'n2' },
      ]),
    ),
    one({ w: 'cut', id: 'n1' }),
  ],
  'a change that a removal hides was seen, also after a write of a peer': [
    one(cell('1', 't', 'one')),
    two({ w: 'cut', id: '1' }),
    peer(set('x', 1)),
    taken,
    plain(push('1')),
  ],
  'a row put in leaves alone the row that has its key since': [
    two(cell('1', 't', 'v0')),
    one(push('5')),
    plain(cell('5', 'id', '1')),
    plain(cell('1', 'id', '5')),
    end(1),
  ],
  'a value that got two names by turns is still what another one put there': [
    two(set('a.c', 'v0')),
    one({ w: 'rename', p: 'a.c', to: 'b' }),
    one({ w: 'rename', p: 'a.b', to: 'c' }),
  ],
  'an edit is in the row that has its key in a list put in since': [
    two(cell('1', 'u', 'v0')),
    three(set('rows', 'v7')),
    one(set('rows', [{ id: '1', t: 'v8' }])),
    plain(set('rows', [])),
  ],
};

/** Writes and ends below a place where the value of an older transaction has a leaf, or nothing. */
export const ON_THE_WAY: Rec = { a: { n: { k: 'k0', j: 'j0' }, m: 0 } };
export const onTheWay = (value: Rec): readonly (readonly Act[])[] => {
  const acts: readonly ((v: string) => Act)[] = [
    (v) => plain(set('a.n.k', v)),
    (v) => three(set('a.n.k', v)),
    (v) => peer(set('a.n.j', v)),
    () => taken,
    () => ({ t: 'abort', at: 'A', txn: 1 }),
    () => end(3),
    () => end(2),
  ];
  let all: (readonly Act[])[] = [
    [
      two({ w: 'delete', p: 'a' }),
      two(set('a', value)),
      one(set('a', { ...value, n: { k: 'v' } })),
    ],
  ];
  for (let n = 3; n < 7; n++)
    all = all.flatMap((h) => acts.map((make) => [...h, make(`v${n}`)]));
  return all;
};
