import { signal, type WritableSignal } from '@angular/core';
import { createTransaction } from '../../concurrent/transaction';
import {
  type DotFrontier,
  keyedArray,
  type MergeFn,
  type OpEnvelope,
  type OpSync,
  opSync,
  type SyncedFork,
  syncedFork,
} from '../op-sync';
import { structEq } from '../predicates';
import { createStoreContext, toStore } from '../store';
import { transactionHold } from '../transaction-hold';

/**
 * Lists that several people write while transactions are held and forks are open, on real stores.
 *
 * Every value written is a number of its own, so what somebody was shown says what they had met. A
 * write is judged by the list its author was shown before it and the list they made of it, never by
 * what was sent. The laws:
 *
 *  - all replicas end with the same list, which is what each new one gets from a snapshot;
 *  - an edit is shown at the end, unless somebody who was shown it wrote over it or removed the row.
 *  - a row nobody removed is there, and one that somebody removed who was shown it as it stands is not,
 *    unless it was put in again;
 *  - of edits of one cell beside each other one shows;
 *  - nothing an aborted transaction wrote is in a document or was sent.
 */
type Row = { readonly id: number } & { readonly [field: string]: number };
type Rows = readonly Row[];
type Act = {
  readonly by: string;
  readonly before: Rows;
  readonly after: Rows;
  /** Whether it came to count: a transaction that ended well, a fork that was committed. */
  state: 'open' | 'done' | 'gone';
  readonly isFork?: boolean;
  /** Of a fork: what it was committed over. */
  over?: Rows;
  /** Of a fork: a transaction was held as it was committed. */
  isBesideHeld?: boolean;
  /** Of a write in a scope with a frontier of its own: what was shown as that was captured. */
  readonly seen?: Rows;
};
export type HoldKind = {
  readonly replicas: 2 | 3;
  readonly isKeyed: boolean;
  /** Rows are put in, taken out and moved too. */
  readonly shapes?: boolean;
  readonly forks?: boolean;
  /** Who has a transaction open writes nothing beside it. */
  readonly isAlone?: boolean;
  /** Up to two transactions of one replica are open at once. */
  readonly isTwice?: boolean;
  /** Rows are merged by a function of the app. */
  readonly hasItem?: boolean;
  /** One field of a row is a list of rows. */
  readonly isNested?: boolean;
  /** A row that is put in can have the key of another one. */
  readonly hasTwins?: boolean;
  /**
   * Rows that were taken out are put in again, as their author saw them last or with a change. An edit
   * of somebody else in the row as it was is beside the new one then, and may lose to it.
   */
  readonly putsBack?: boolean;
  /** Some writes are made in a scope with a frontier captured earlier. */
  readonly hasScopes?: boolean;
  /** Some plain writes are overrides. */
  readonly hasOverrides?: boolean;
  /** The document is started anew now and then, whatever is held or forked. */
  readonly hasCuts?: boolean;
  /**
   * Only that all end the same, and that nothing aborted is left: an override takes what it had not
   * met, a cut forgets who wrote what, a list in a row is one value, twins cannot be told apart. A row
   * function knows one ancestor, the row its writer replaced: where one side had written the row twice, or
   * had taken it out and put it back, a field only the other side changed can go too.
   */
  readonly isLax?: boolean;
  readonly steps?: number;
};

const FIELDS = ['a', 'b', 'c'];
const rng = (seed: number) => {
  let x = (seed * 2654435761) >>> 0 || 1;
  return (n: number): number => {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    return x % n;
  };
};

const emptyCell = ({ isNested }: HoldKind): unknown =>
  isNested ? [{ id: 1, a: 0 }] : 0;
/** Every number in a value, however deep. */
const numbersIn = (v: unknown): number[] =>
  typeof v === 'number'
    ? [v]
    : Object.values(v as object).flatMap((x) => numbersIn(x));

export const faults = new Set<'stamps are lost' | 'an abort counts'>();

/** Field by field, as an app would write it. */
const mergeRow: MergeFn = (ancestor, mine, theirs) => {
  if (mine === undefined || theirs === undefined) return mine ?? theirs;
  const [was, own, other] = [ancestor ?? {}, mine, theirs] as Row[];
  const isOwn = (k: string): boolean => !structEq(own[k], was[k]);
  return Object.fromEntries(
    Object.keys({ ...other, ...own }).map((k) => [
      k,
      isOwn(k) ? own[k] : other[k],
    ]),
  );
};

const replicaOf = (
  origin: string,
  { isKeyed, hasItem }: HoldKind,
  base: Rows,
) => {
  let at = 0;
  const lost: string[] = [];
  const store = toStore(signal({ list: base }), createStoreContext());
  const sync = opSync(store as unknown as WritableSignal<{ list: Rows }>, {
    origin,
    writer: origin,
    driver: () => ({ destroy: () => undefined }),
    policies: isKeyed
      ? [
          {
            path: 'list',
            merge: keyedArray(
              (r) => (r as Row).id,
              hasItem ? { item: mergeRow } : undefined,
            ),
          },
        ]
      : [],
    clock: {
      next: () => ({ p: ++at, l: 0 }),
      observe: ({ p }: { p: number }) => void (at = Math.max(at, p)),
    } as never,
    hold: transactionHold({
      onLost: (one) => lost.push(JSON.stringify(one)),
    }),
  }) as OpSync<{ list: Rows }>;
  const out: OpEnvelope[] = [];
  sync.subscribe((e) => out.push(JSON.parse(JSON.stringify(e)) as OpEnvelope));
  return {
    sync,
    out,
    lost,
    list: (): Rows => store().list as Rows,
    set: (rows: Rows) => store.list.set(rows as never),
    fork: () =>
      syncedFork(sync as unknown as OpSync, store as never) as SyncedFork<{
        list: Rows;
      }>,
    /** How many envelopes of each other replica it took. */
    took: new Map<string, number>(),
    /** Each row it was shown, or put in, as it was last. */
    known: new Map(base.map((r) => [r.id, r])),
    look: undefined as
      | { readonly at: DotFrontier; readonly rows: Rows }
      | undefined,
  };
};
type Rep = ReturnType<typeof replicaOf>;

/** The first law a history breaks, or null. `told` hears of each step. */
export const holdBreaks = (
  seed: number,
  kind: HoldKind,
  told?: (line: string) => void,
): string | null => {
  const int = rng(seed);
  const base = Array.from(
    { length: 2 + int(3) },
    (_, i) => ({ id: i + 1, a: 0, b: 0, c: emptyCell(kind) }) as unknown as Row,
  );
  const reps = Array.from({ length: kind.replicas }, (_, i) =>
    replicaOf('ABC'[i], kind, base),
  );
  const acts: Act[] = [];
  type Draft = {
    readonly fork: SyncedFork<{ list: Rows }>;
    readonly acts: Act[];
    readonly known: Map<number, Row>;
  };
  const drafts = new Map<Rep, Draft>();
  let n = 100;
  let ids = 10;
  const cellAfter = (cell: unknown): unknown => {
    const rows = cell as { id: number; a: number }[];
    const i = int(rows.length + 1);
    if (i === rows.length) return [...rows, { id: ++ids, a: ++n }];
    return int(3) ? rows.with(i, { ...rows[i], a: ++n }) : rows.toSpliced(i, 1);
  };
  const change = (rows: Rows, known: Map<number, Row>): Rows => {
    const i = rows.length ? int(rows.length) : 0;
    if (kind.putsBack && !int(4)) {
      const gone = [...known.values()].filter(
        ({ id }) => !rows.some((r) => r.id === id),
      );
      const row = gone.length ? gone[int(gone.length)] : undefined;
      const to = int(2) ? { [FIELDS[int(3)]]: ++n } : {};
      if (row) return rows.toSpliced(i, 0, { ...row, ...to });
    }
    const x = kind.shapes ? int(10) : 0;
    if (!rows.length || x === 9)
      return rows.toSpliced(i, 0, {
        id: kind.hasTwins && rows.length && !int(3) ? rows[i].id : ++ids,
        a: ++n,
        b: 0,
        c: emptyCell(kind),
      } as unknown as Row);
    if (x >= 7) return rows.toSpliced(i, 1);
    if (x === 6) return [...rows.slice(i), ...rows.slice(0, i)];
    let out = rows;
    // one write in three edits two rows
    for (const j of int(3) ? [i] : [i, int(rows.length)]) {
      const f = FIELDS[int(3)];
      const v = kind.isNested && f === 'c' ? cellAfter(out[j][f]) : ++n;
      out = out.with(j, { ...out[j], [f]: v } as Row);
    }
    return out;
  };
  const say = (line: string, x?: Rep): void =>
    told?.(`${line}${x ? ` ${JSON.stringify(x.list())}` : ''}`);
  const write = (
    by: Rep,
    read: () => Rows,
    set: (rows: Rows) => void,
    state: Act['state'],
    more: Pick<Act, 'isFork' | 'seen'> = {},
  ): Act => {
    const before = read();
    const known = more.isFork ? (drafts.get(by) as Draft).known : by.known;
    for (const row of before) known.set(row.id, row);
    const after = change(before, known);
    for (const row of after) known.set(row.id, row);
    set(after);
    const act: Act = { by: by.sync.origin, before, after, state, ...more };
    acts.push(act);
    return act;
  };
  const isOwed = (to: Rep): Rep[] =>
    reps.filter(
      (from) =>
        from !== to && (to.took.get(from.sync.origin) ?? 0) < from.out.length,
    );
  const deliver = (to: Rep): void => {
    const from = isOwed(to);
    if (!from.length) return;
    const { out, sync } = from[int(from.length)];
    const at = to.took.get(sync.origin) ?? 0;
    const env = out[at];
    to.sync.receive(
      faults.has('stamps are lost')
        ? { ...env, ops: env.ops.map((op) => ({ ...op, st: undefined })) }
        : env,
    );
    to.took.set(sync.origin, at + 1);
    say(`${to.sync.origin} takes ${sync.origin}${at + 1}`, to);
  };
  type Open = {
    readonly txn: ReturnType<typeof createTransaction>;
    readonly acts: Act[];
  };
  const open = new Map<Rep, Open[]>();
  const end = (x: Rep, isGood: boolean): void => {
    const all = open.get(x) as Open[];
    const [{ txn, acts: mine }] = all.splice(int(all.length), 1);
    if (!all.length) open.delete(x);
    if (isGood) txn.clear();
    else txn.restore();
    x.sync.flush();
    const isDone = isGood || faults.has('an abort counts');
    for (const act of mine) act.state = isDone ? 'done' : 'gone';
    say(`${x.sync.origin} ${isGood ? 'ends' : 'aborts'}`, x);
  };
  const commit = (x: Rep): void => {
    const draft = drafts.get(x) as Draft;
    drafts.delete(x);
    const held = open.get(x)?.at(-1);
    for (const act of draft.acts) {
      act.over = x.list();
      act.isBesideHeld = !!held;
    }
    if (held && int(2)) {
      held.txn.enter(() => draft.fork.commit());
      held.acts.push(...draft.acts);
      say(`${x.sync.origin} commits in its transaction`, x);
      return;
    }
    draft.fork.commit();
    x.sync.flush();
    for (const act of draft.acts) act.state = 'done';
    say(`${x.sync.origin} commits`, x);
  };

  const deliverAll = (): void => {
    while (reps.some((x) => isOwed(x).length))
      for (const x of reps) {
        deliver(x);
        x.sync.flush();
      }
  };
  const cut = (x: Rep): void => {
    deliverAll();
    x.sync.seed();
    const state = JSON.stringify(x.sync.snapshot());
    for (const to of reps) {
      if (to === x) continue;
      to.sync.hydrate(JSON.parse(state) as never);
      to.took.set(x.sync.origin, x.out.length);
    }
    say(`${x.sync.origin} starts the document anew`, x);
  };

  for (let k = 0; k < (kind.steps ?? 8 + int(10)); k++) {
    const x = reps[int(reps.length)];
    const held = open.get(x);
    const draft = drafts.get(x);
    if (kind.hasCuts && !int(8)) {
      cut(x);
      continue;
    }
    if (kind.hasScopes && !int(5)) {
      const { look } = x;
      if (!look) x.look = { at: x.sync.captureFrontier(), rows: x.list() };
      else {
        x.look = undefined;
        const send = (next: Rows): void =>
          x.sync.commitScope(look.at, () => {
            x.set(next);
            x.sync.flush();
          });
        write(x, x.list, send, 'done', { seen: look.rows });
      }
      say(`${x.sync.origin} ${look ? 'writes in a scope' : 'looks'}`, x);
      continue;
    }
    const what = int(kind.forks ? 13 : 10);
    if (what < 3 || (kind.isAlone && held && (what < 5 || what > 9)))
      deliver(x);
    else if (what < 5) {
      const set = (rows: Rows): void => {
        x.set(rows);
        x.sync.flush();
      };
      if (kind.hasOverrides && !int(3))
        write(x, x.list, (rows) => x.sync.override(() => set(rows)), 'done');
      else write(x, x.list, set, 'done');
      say(`${x.sync.origin} writes`, x);
    } else if (what < 8) {
      const all = held ?? [];
      if (!all.length || (kind.isTwice && all.length < 2 && !int(3)))
        all.push({ txn: createTransaction(), acts: [] });
      open.set(x, all);
      const to = all[int(all.length)];
      to.txn.enter(() => to.acts.push(write(x, x.list, x.set, 'open')));
      x.sync.flush();
      say(`${x.sync.origin} writes in its transaction`, x);
    } else if (what < 10) {
      if (held) end(x, int(3) > 0);
    } else if (draft && int(2)) commit(x);
    else {
      const to = draft ?? { fork: x.fork(), acts: [], known: new Map(x.known) };
      drafts.set(x, to);
      const { store } = to.fork;
      const list = (): Rows => (store() as { list: Rows }).list;
      to.acts.push(
        write(x, list, (rows) => store.set({ list: rows } as never), 'open', {
          isFork: true,
        }),
      );
      say(`${x.sync.origin} writes in its fork ${JSON.stringify(list())}`);
    }
  }
  for (const x of [...drafts.keys()]) commit(x);
  for (const x of [...open.keys()]) while (open.has(x)) end(x, int(3) > 0);
  deliverAll();

  const late = replicaOf('late', kind, []);
  late.sync.hydrate(
    JSON.parse(JSON.stringify(reps[0].sync.snapshot())) as never,
  );
  const [first, ...others] = [...reps, late].map((x) =>
    JSON.stringify(x.list().map((r) => Object.entries(r).sort())),
  );
  const list = reps[0].list();
  if (others.some((x) => x !== first))
    return `apart: ${JSON.stringify([...reps, late].map((x) => x.list()))}`;
  return (
    (kind.isLax ? null : lostIn(acts, base, list, reps)) ??
    abortedIn(acts, list, reps)
  );
};

const lostIn = (
  acts: readonly Act[],
  base: Rows,
  list: Rows,
  reps: readonly Rep[],
): string | null => {
  const shown = JSON.stringify(list);
  const lost = reps.flatMap((x) => x.lost).join();
  const done = acts.filter((x) => x.state === 'done');
  const byId = (rows: Rows) => new Map(rows.map((r) => [r.id, r]));
  type Edit = { readonly v: number; readonly was: number | undefined };
  const edits = new Map<string, Edit[]>();
  // an empty cell of a row that was put in again is a value of its own
  let blank = 0;
  const removed: Row[] = [];
  // of these, what is asked to stay away: not what a fork took out that was committed beside something held
  const taken: Row[] = [];
  const again = new Set<number>();
  const put = new Set(base.map((r) => r.id));
  const isShown = (v: number): boolean =>
    list.some((r) => FIELDS.some((f) => r[f] === v));
  // a fork that was shown a value of a transaction, and is committed with it, makes it its own
  const ofGone = new Set(
    acts
      .filter((x) => x.state === 'gone')
      .flatMap(({ before, after }) => {
        const had = before.flatMap((r) => Object.values(r));
        return after
          .flatMap((r) => FIELDS.map((f) => r[f]))
          .filter((v) => v && !had.includes(v));
      }),
  );
  // who wrote a value, or put a row in: in a scope the author has seen what is their own all the same
  const wrote = new Map<string, string>();
  for (const { by, before, after } of acts)
    for (const row of after)
      for (const k of ['id', ...FIELDS]) {
        const old = byId(before).get(row.id);
        if (old?.[k] !== row[k] && !wrote.has(`${k} ${row[k]}`))
          wrote.set(`${k} ${row[k]}`, by);
      }
  const asSeen = (by: string, row: Row, seen: Rows): Row[] => {
    const old = byId(seen).get(row.id);
    const isOwn = (k: string) => (wrote.get(`${k} ${row[k]}`) ?? by) === by;
    if (!old && !isOwn('id')) return [];
    const cells = FIELDS.map((f) => [f, isOwn(f) ? row[f] : (old?.[f] ?? 0)]);
    return [{ id: row.id, ...Object.fromEntries(cells) } as Row];
  };
  for (const act of done) {
    const { by, before, after, isFork, seen } = act;
    const older = acts.slice(0, acts.indexOf(act));
    const [was, is] = [byId(before), byId(after)];
    const gone = before.filter((r) => !is.has(r.id));
    removed.push(...(seen ? gone.flatMap((r) => asSeen(by, r, seen)) : gone));
    if (!seen && !act.isBesideHeld) taken.push(...gone);
    for (const row of after) {
      const old = was.get(row.id);
      // a row that is put in again is a new one: each of its cells is an edit beside those of others
      const isBack =
        !old &&
        (base.some((r) => r.id === row.id) ||
          older.some((x) => byId(x.after).has(row.id)));
      if (!old) put.add(row.id);
      if (isBack) again.add(row.id);
      for (const f of FIELDS) {
        const isTaken = isFork && ofGone.has(row[f]) && isShown(row[f]);
        if (!isBack && ((old?.[f] === row[f] && !isTaken) || !row[f])) continue;
        const key = `${row.id}.${f}`;
        const all = edits.get(key) ?? [];
        const v = row[f] || --blank;
        edits.set(key, [...all, { v, was: isTaken ? 0 : old?.[f] }]);
      }
    }
  }
  // what each value stood over, whatever came of it: who takes it away has seen that as well
  const under = new Map<number, number[]>();
  for (const { before, after, over = before } of acts)
    for (const row of after)
      for (const f of FIELDS) {
        const seen = [before, over].map((x) => byId(x).get(row.id)?.[f] ?? 0);
        const was = seen.filter((v) => v && v !== row[f]);
        if (was.length && !seen.slice(0, 1).includes(row[f]))
          under.set(row[f], was);
      }
  const isOver = (v: number | undefined, of: number): boolean =>
    v !== undefined &&
    (v === of || (under.get(v) ?? []).some((w) => isOver(w, of)));
  // a plain write, or a commit, in a row that only a transaction had put there waits for that, and falls with it.
  // Where the transaction wrote over it before that, the hold does not tell of it
  const only = new Set(
    acts
      .filter((x) => x.state === 'gone')
      .flatMap(({ before, after }) =>
        after.map((r) => r.id).filter((id) => !byId(before).has(id)),
      ),
  );
  const isUntold = (v: number): boolean =>
    done.some(
      ({ before, after }) =>
        after.some(
          (r) =>
            only.has(r.id) &&
            (!put.has(r.id) || removed.some(({ id }) => id === r.id)) &&
            !structEq(r, byId(before).get(r.id)),
        ) && after.some((r) => Object.values(r).includes(v)),
    ) &&
    acts.some(
      ({ state, isFork, before, after }) =>
        state === 'gone' &&
        (isFork || before.some((r) => Object.values(r).includes(v))) &&
        !after.some((r) => Object.values(r).includes(v)),
    );
  const end = byId(list);
  for (const id of put)
    if (!end.has(id) && !removed.some((r) => r.id === id)) {
      if (!lost.includes(`"id":${id}`))
        return `row ${id} is gone, and nobody removed it: ${shown}`;
    }
  for (const r of list) {
    const isAsGone = taken.some((x) => x.id === r.id && structEq(x, r));
    if (isAsGone && !again.has(r.id))
      return `row ${r.id} is back as it was removed, and nobody put it in again: ${shown}`;
  }
  for (const [key, all] of edits) {
    const [id, f] = [Number(key.split('.')[0]), key.split('.')[1]];
    const cell = end.get(id)?.[f];
    // where one of them went with the row, another can have gone with that, and the row can stay all the same
    const isLeft = all.every(
      ({ v }) =>
        v > 0 &&
        !removed.some((r) => r.id === id && isOver(r[f], v)) &&
        !lost.includes(String(v)) &&
        !isUntold(v),
    );
    if (cell !== undefined && isLeft && !again.has(id))
      if (!all.some(({ v }) => v === cell))
        return `${cell} at ${key} is none of what was written there: ${shown}`;
    // what each one replaced, and what that one had replaced
    const over = (e: Edit): number[] => {
      const next = all.find((x) => x.v === e.was);
      return next ? [next.v, ...over(next)] : [];
    };
    const last = all.find((e) => over(e).length === all.length - 1);
    if (
      !last ||
      last.v < 0 ||
      lost.includes(String(last.v)) ||
      isUntold(last.v)
    )
      continue;
    const row = end.get(id);
    if (row?.[f] === last.v) continue;
    // the row can have come back since, by an edit of somebody who had not met its removal
    if (removed.some((r) => r.id === id && isOver(r[f], last.v))) continue;
    return `${last.v} at ${key} is gone, and nobody who was shown it took it away: ${shown}`;
  }
  return null;
};

const abortedIn = (
  acts: readonly Act[],
  list: Rows,
  reps: readonly Rep[],
): string | null => {
  const shown = JSON.stringify(list);
  const sent = JSON.stringify(reps.map((x) => x.out)) + shown;
  // a fork that began over it, and was committed with it, made it its own
  const kept = acts
    .filter((x) => x.state === 'done')
    .flatMap(({ isFork, before, after }) => {
      if (isFork) return numbersIn(after);
      // so did a write that put a row in again as it had been shown
      const had = new Set(numbersIn(before));
      return numbersIn(after).filter((v) => !had.has(v));
    });
  for (const { state, before, after } of acts) {
    if (state !== 'gone') continue;
    const had = new Set([...numbersIn(before), ...kept]);
    for (const v of numbersIn(after))
      if (v > 100 && !had.has(v) && new RegExp(`:${v}\\b`).test(sent))
        return `${v} of an aborted transaction is there: ${shown}`;
  }
  return null;
};

const BY_KEY: HoldKind = {
  ...{ replicas: 2, isKeyed: true, shapes: true, forks: true },
};

export const HOLD_KINDS: Readonly<Record<string, HoldKind>> = {
  'two, by key': { replicas: 2, isKeyed: true, shapes: true },
  'two, by key, nothing beside a transaction': {
    ...{ replicas: 2, isKeyed: true, shapes: true, isAlone: true },
  },
  'three, by key': { replicas: 3, isKeyed: true, shapes: true },
  'three, by key, nothing beside a transaction': {
    ...{ replicas: 3, isKeyed: true, shapes: true, isAlone: true },
  },
  'two, edits by position': { replicas: 2, isKeyed: false },
  'three, edits by position': { replicas: 3, isKeyed: false },
  'two, by key, forks': {
    ...{ replicas: 2, isKeyed: true, shapes: true, forks: true },
  },
  'three, by key, forks': {
    ...{ replicas: 3, isKeyed: true, shapes: true, forks: true },
  },
  'three, edits by position, forks': {
    ...{ replicas: 3, isKeyed: false, forks: true },
  },
  'three, by key, rows put back, forks': {
    ...{ ...BY_KEY, replicas: 3, putsBack: true },
  },
  'three, by key, scopes': {
    ...{ replicas: 3, isKeyed: true, shapes: true, hasScopes: true },
  },
  'two, by key, two transactions, forks': { ...BY_KEY, isTwice: true },
  'two, by key, a row function, forks': {
    ...{ ...BY_KEY, hasItem: true, isLax: true },
  },
  'three, by key, lists in rows': {
    ...{ ...BY_KEY, replicas: 3, isNested: true, isLax: true },
  },
  'three, by position, lists in rows': {
    ...{ ...BY_KEY, replicas: 3, isKeyed: false, isNested: true, isLax: true },
  },
  'three, by key, twins': {
    ...{ ...BY_KEY, replicas: 3, hasTwins: true, isLax: true },
  },
  'three, by key, overrides': {
    ...{ ...BY_KEY, replicas: 3, hasOverrides: true, isLax: true },
  },
  'three, by key, cuts': {
    ...{ ...BY_KEY, replicas: 3, hasCuts: true, isLax: true },
  },
};

/** The first history of a kind that breaks a law. */
export const holdPart = (
  name: string,
  from: number,
  to: number,
): string | null => {
  for (let seed = from; seed < to; seed++) {
    const found = holdBreaks(seed, HOLD_KINDS[name]);
    if (found) return `seed ${seed}: ${found}`;
  }
  return null;
};
