import { isOpaque } from './opaque';
import { hasOwnKey, isRecord, structEq } from './predicates';

// Documents as plain values, with every row of an array told apart from the others: by its key, or
// by a name that follows its content where no key tells it. Used by `txn-hold.ts`.

export type Identity = (item: unknown) => unknown;
/** The keys down to a node; `'*'` stands for a row. */
export type Path = readonly string[];
/** A row by its name, and where no row has that, by its key. */
export type RowAt =
  | { readonly key: unknown; readonly name?: number }
  | { readonly name: number };
export type Step = string | RowAt;
export type At = readonly Step[];

/** Where a row goes: after the nearest of the rows before it that is still there. */
export type Where = {
  readonly order: Order;
  readonly n: number;
  readonly last: boolean;
};
export type Insert = {
  readonly k: 'insert';
  readonly at: At;
  readonly name: number;
  readonly v: unknown;
  readonly to: Where;
  /** The row that has its key was given it since: both stay. */
  readonly beside?: boolean;
};
export type Move = {
  readonly k: 'move';
  readonly at: At;
  readonly row: RowAt;
  readonly to: Where;
};
export type Edit =
  | {
      readonly k: 'set';
      readonly at: At;
      readonly v: unknown;
      /** The key it gives the row it is in, which had another one. */
      readonly rekeys?: { readonly key: unknown };
    }
  /** A value of a record gets another name. */
  | { readonly k: 'rename'; readonly at: At; readonly to: string }
  | { readonly k: 'delete'; readonly at: At }
  | { readonly k: 'remove'; readonly at: At }
  | Insert
  | Move;

export const ABSENT = Symbol('absent');
/** What was walked, copied and looked up so far: the specs bound the cost with it. */
export const work = { steps: 0 };

export const isList = (v: unknown): v is readonly unknown[] =>
  Array.isArray(v) && !isOpaque(v);
export const isContainer = (v: unknown): boolean => isList(v) || isRecord(v);
export const takesOut = (e: Edit): boolean =>
  e.k === 'delete' || e.k === 'remove';
export const overwrites = (e: Edit): boolean => e.k === 'set' || takesOut(e);
const lastRowOf = (at: At): number =>
  at.findLastIndex((s) => typeof s !== 'string');
/** The list a change gives a row of another key in, or the record it gives a value another name in. */
export const renamedIn = (e: Edit): At | undefined => {
  if (e.k === 'rename') return e.at.slice(0, -1);
  return e.k === 'set' && e.rekeys ? e.at.slice(0, lastRowOf(e.at)) : undefined;
};
export const target = (e: Edit): At => {
  if (e.k === 'insert') return [...e.at, { name: e.name }];
  if (e.k === 'rename') return [...e.at.slice(0, -1), e.to];
  return e.k === 'move' ? [...e.at, e.row] : e.at;
};
export const pathOf = (at: At): Path =>
  at.map((s) => (typeof s === 'string' ? s : '*'));
/** The keys down to the array that is sent as one value, or to the node itself. */
export const registerOf = (at: At): Path => {
  const end = at.findIndex((s) => typeof s !== 'string');
  return (end < 0 ? at : at.slice(0, end)) as string[];
};
/** What a change is told by: one that gives another key, or name, by both. */
export const toldBy = (e: Edit): readonly At[] => {
  if (e.k === 'rename') return [e.at, target(e)];
  if (e.k !== 'set' || !e.rekeys) return [target(e)];
  const n = lastRowOf(e.at);
  return [e.at.slice(0, n + 1), [...e.at.slice(0, n), e.rekeys]];
};
export const registersOf = (e: Edit): readonly Path[] =>
  (e.k === 'rename' ? [e.at, target(e)] : [e.at]).map(registerOf);

const put = (record: object, key: string, value: unknown): void => {
  if (key !== '__proto__') (record as Record<string, unknown>)[key] = value;
  else
    Object.defineProperty(record, key, {
      value,
      configurable: true,
      enumerable: true,
      writable: true,
    });
};
export const recordOf = (key: string, value: unknown): object => {
  const out = {};
  put(out, key, value);
  return out;
};

/** `undefined` held as a value, told apart from a place out of reach. */
const NOTHING = Symbol('undefined');
const wrapped = (v: unknown): unknown => (v === undefined ? NOTHING : v);
export const plainOf = (v: unknown): unknown =>
  v === NOTHING || v === ABSENT ? undefined : v;
export const isThere = (v: unknown): boolean => v !== undefined && v !== ABSENT;

// ── the rows of an array ────────────────────────────────────────────────────

type Places = Map<unknown, number | readonly number[]>;

const noted = (places: Places, key: unknown, i: number): void => {
  const was = places.get(key);
  if (was === undefined) places.set(key, i);
  else if (typeof was === 'number') places.set(key, [was, i]);
  else (was as number[]).push(i);
};
const alone = (places: Places, key: unknown): number => {
  const at = places.get(key);
  return typeof at === 'number' ? at : -1;
};
const placesOf = (keys: readonly unknown[] | undefined): Places => {
  const at: Places = new Map();
  keys?.forEach((key, i) => key !== undefined && noted(at, key, i));
  work.steps += keys?.length ?? 0;
  return at;
};

/** Which rows an array holds, by index. One is shared by arrays that hold the same rows. */
export class Rows {
  private byKey?: Places;
  private byName?: Map<number, number>;
  constructor(
    readonly names: readonly number[],
    readonly keys: readonly unknown[] | undefined,
  ) {}

  places(): Places {
    return (this.byKey ??= placesOf(this.keys));
  }
  find(at: RowAt): number {
    work.steps++;
    const met = 'key' in at ? alone(this.places(), at.key) : -1;
    if (at.name === undefined || this.names[met] === at.name) return met;
    if (!this.byName) {
      this.byName = new Map(this.names.map((name, i) => [name, i]));
      work.steps += this.names.length;
    }
    return this.byName.get(at.name) ?? met;
  }
  rowAt(i: number): RowAt {
    const key = this.keys?.[i];
    const name = this.names[i];
    return key !== undefined && alone(this.places(), key) >= 0
      ? { key, name }
      : { name };
  }
  /** Whether each row has a key of its own, or the array none at all. */
  isPlain(): boolean {
    return !this.keys || this.places().size === this.keys.length;
  }
}

/** The rows of an array as someone saw them, in order. */
export class Order {
  static readonly NONE = new Order(new Rows([], undefined));
  constructor(
    private readonly rows: Rows,
    private readonly from?: readonly number[],
    private readonly names?: readonly number[],
  ) {}
  at(i: number): RowAt {
    const j = this.from ? this.from[i] : i;
    return j < 0 ? { name: (this.names as number[])[i] } : this.rows.rowAt(j);
  }
}

/** The rows of every array met, by its reference and by what tells its rows apart. */
export class Book {
  private last = 0;
  private lists = new Map<Identity | undefined, WeakMap<object, Rows>>();
  constructor(
    private readonly identityAt: (path: Path) => Identity | undefined,
  ) {}

  name(): number {
    return ++this.last;
  }
  clear(): void {
    this.lists = new Map();
  }
  known(list: readonly unknown[], path: Path): Rows | undefined {
    return this.lists.get(this.identityAt(path))?.get(list);
  }
  isKnown(list: readonly unknown[]): boolean {
    for (const of of this.lists.values()) if (of.has(list)) return true;
    return false;
  }
  note(list: readonly unknown[], path: Path, rows: Rows): void {
    const identity = this.identityAt(path);
    let of = this.lists.get(identity);
    if (!of) this.lists.set(identity, (of = new WeakMap()));
    of.set(list, rows);
  }
  keyOf(v: unknown, path: Path): unknown {
    const identity = this.identityAt(path);
    return identity && isContainer(v) ? identity(v) : undefined;
  }
  keysOf(list: readonly unknown[], path: Path): readonly unknown[] | undefined {
    const identity = this.identityAt(path);
    work.steps += list.length;
    return (
      identity && list.map((v) => (isContainer(v) ? identity(v) : undefined))
    );
  }
  rows(list: readonly unknown[], path: Path): Rows {
    const known = this.known(list, path);
    if (known) return known;
    const names = Array.from(list, () => this.name());
    const rows = new Rows(names, this.keysOf(list, path));
    this.note(list, path, rows);
    return rows;
  }

  /** The value one step down; ABSENT for a key that is not there; undefined out of reach. */
  child(v: unknown, at: At, i: number): unknown {
    const step = at[i];
    work.steps++;
    if (typeof step === 'string') {
      if (!isRecord(v)) return undefined;
      return hasOwnKey(v, step) ? wrapped(v[step]) : ABSENT;
    }
    if (!isList(v)) return undefined;
    const n = this.rows(v, pathOf(at.slice(0, i))).find(step);
    return n < 0 ? undefined : wrapped(v[n]);
  }
  node(tree: unknown, at: At): unknown {
    let v = wrapped(tree);
    for (let i = 0; i < at.length && v !== undefined; i++)
      v = this.child(v, at, i);
    return v;
  }
  holds(tree: unknown, at: At): boolean {
    return isThere(this.node(tree, at));
  }
  /** A value about to be held: an array met elsewhere already is copied, so its rows are its own. */
  own(v: unknown): unknown {
    if (isList(v)) {
      const items = v.map((x) => this.own(x));
      const same =
        !this.isKnown(v) && items.every((x, i) => Object.is(x, v[i]));
      return same ? v : items;
    }
    if (!isRecord(v)) return v;
    let out: object = v;
    for (const k of Object.keys(v)) {
      const x = this.own(v[k]);
      if (Object.is(x, v[k])) continue;
      if (out === v) out = { ...v };
      put(out, k, x);
    }
    return out;
  }
}

// ── a document with changes made in it ──────────────────────────────────────

/** The rows of one array while it changes: a chain, so that a row goes in or out in one step. */
class Chain {
  private readonly next: number[] = [];
  private readonly prev: number[] = [];
  private readonly values: unknown[];
  private readonly names: number[];
  private readonly keys: unknown[] | undefined;
  readonly byKey: Places = new Map();
  private readonly byName = new Map<number, number>();
  constructor(list: readonly unknown[], rows: Rows) {
    // slot 0 is both ends
    this.values = [undefined, ...list];
    this.names = [0, ...rows.names];
    this.keys = rows.keys && [undefined, ...rows.keys];
    const n = this.values.length;
    for (let i = 0; i < n; i++) {
      this.next.push((i + 1) % n);
      this.prev.push((i + n - 1) % n);
      if (i) this.tell(i);
    }
    work.steps += n;
  }
  private tell(slot: number): void {
    this.byName.set(this.names[slot], slot);
    const key = this.keys?.[slot];
    if (key !== undefined) noted(this.byKey, key, slot);
  }
  find(at: RowAt): number {
    work.steps++;
    const named = this.byName.get(at.name as number);
    return named ?? ('key' in at ? alone(this.byKey, at.key) : -1);
  }
  get(slot: number): unknown {
    return this.values[slot];
  }
  set(slot: number, v: unknown): void {
    this.values[slot] = v;
  }
  replace(slot: number, name: number, v: unknown): void {
    this.byName.delete(this.names[slot]);
    this.names[slot] = name;
    this.byName.set(name, slot);
    this.values[slot] = v;
  }
  retell(slot: number, key: unknown): void {
    this.forget(slot);
    (this.keys as unknown[])[slot] = key;
    this.tell(slot);
  }
  add(name: number, key: unknown, v: unknown, to: Where): void {
    const slot = this.values.push(v) - 1;
    this.names.push(name);
    this.keys?.push(key);
    this.link(slot, to);
    this.tell(slot);
  }
  move(slot: number, to: Where): void {
    this.remove(slot);
    this.link(slot, to);
    this.tell(slot);
  }
  remove(slot: number): void {
    this.next[this.prev[slot]] = this.next[slot];
    this.prev[this.next[slot]] = this.prev[slot];
    this.forget(slot);
  }
  private forget(slot: number): void {
    this.byName.delete(this.names[slot]);
    const key = this.keys?.[slot];
    const at = this.byKey.get(key);
    if (at === undefined) return;
    const left = typeof at === 'number' ? [] : at.filter((s) => s !== slot);
    if (!left.length) this.byKey.delete(key);
    else this.byKey.set(key, left.length === 1 ? left[0] : left);
  }
  private link(slot: number, { order, n, last }: Where): void {
    let before = last ? this.prev[0] : 0;
    for (let i = n - 1; i >= 0 && !last && !before; i--)
      before = Math.max(0, this.find(order.at(i)));
    const after = this.next[before];
    this.next[before] = this.prev[after] = slot;
    this.prev[slot] = before;
    this.next[slot] = after;
  }
  /** Writes the rows into `list`, in order. */
  into(list: unknown[]): Rows {
    const names: number[] = [];
    const keys: unknown[] | undefined = this.keys && [];
    list.length = 0;
    for (let s = this.next[0]; s; s = this.next[s]) {
      list.push(this.values[s]);
      names.push(this.names[s]);
      keys?.push(this.keys?.[s]);
    }
    work.steps += list.length;
    return new Rows(names, keys);
  }
}

/** A document that changes are applied to: each container they touch is copied once. */
export class Draft {
  private readonly made = new Set<unknown>();
  private readonly rows = new Map<unknown, Rows>();
  private readonly chains = new Map<unknown, Chain>();
  constructor(
    private root: unknown,
    private readonly book: Book,
    /** Where the root lies in its document. */
    private readonly above: Path = [],
  ) {}

  /** Takes a change in; false, and nothing is changed, where its target is not there. */
  apply(e: Edit): boolean {
    if (e.k === 'insert' || e.k === 'move') return this.place(e);
    if (!e.at.length) {
      if (e.k === 'set') this.root = e.v;
      return true;
    }
    const way = e.at.slice(0, -1);
    const last = e.at[e.at.length - 1];
    const holder = this.node(way);
    if (typeof last === 'string') {
      if (!isRecord(holder)) return false;
      const has = hasOwnKey(holder, last);
      if (e.k === 'set') {
        put(this.open(way), last, e.v);
        if (e.rekeys) this.rekey(e.at, e.rekeys.key);
        return true;
      }
      if (!has) return e.k !== 'rename';
      const record = this.open(way) as Record<string, unknown>;
      const v = record[last];
      delete record[last];
      if (e.k === 'rename') put(record, e.to, v);
      return true;
    }
    if (!isList(holder)) return false;
    const path = pathOf(way);
    const i = this.find(holder, last, path);
    if (e.k === 'set') {
      if (i >= 0) this.write(this.open(way), i, e.v);
      return i >= 0;
    }
    // a row that is gone already is out; one whose key is there twice cannot be told
    if (i < 0) return 'key' in last && !this.hasKey(holder, last.key, path);
    const chain = this.chain(this.open(way), path);
    chain.remove(chain.find(last));
    return true;
  }
  private rekey(at: At, key: unknown): void {
    const n = lastRowOf(at);
    // a value of one row alone
    if (n < 0) return;
    const list = at.slice(0, n);
    const chain = this.chain(this.open(list), pathOf(list));
    chain.retell(chain.find(at[n] as RowAt), key);
  }
  private place(e: Insert | Move): boolean {
    const path = pathOf(e.at);
    const holder = this.node(e.at);
    if (!isList(holder)) return false;
    if (e.k === 'move' && this.find(holder, e.row, path) < 0) return false;
    const chain = this.chain(this.open(e.at), path);
    if (e.k === 'move') {
      chain.move(chain.find(e.row), e.to);
      return true;
    }
    const key = this.book.keyOf(e.v, [...this.above, ...path]);
    const met = key === undefined || e.beside ? -1 : chain.find({ key });
    if (met >= 0) chain.replace(met, e.name, e.v);
    else chain.add(e.name, key, e.v, e.to);
    return true;
  }

  node(at: At): unknown {
    let v = wrapped(this.root);
    for (let i = 0; i < at.length && v !== undefined; i++) {
      const step = at[i];
      if (typeof step === 'string') v = this.book.child(v, at, i);
      else if (!isList(v)) return undefined;
      else {
        const n = this.find(v, step, pathOf(at.slice(0, i)));
        v = n < 0 ? undefined : wrapped(this.read(v, n));
      }
    }
    return v;
  }
  holds(at: At): boolean {
    return isThere(this.node(at));
  }
  hasKey(list: unknown, key: unknown, path: Path): boolean {
    const of = this.chains.get(list)?.byKey ?? this.rowsOf(list, path).places();
    return of.has(key);
  }
  private rowsOf(list: unknown, path: Path): Rows {
    return (
      this.rows.get(list) ??
      this.book.rows(list as readonly unknown[], [...this.above, ...path])
    );
  }
  private find(list: unknown, at: RowAt, path: Path): number {
    return (this.chains.get(list) ?? this.rowsOf(list, path)).find(at);
  }
  private read(list: unknown, i: number): unknown {
    const chain = this.chains.get(list);
    return chain ? chain.get(i) : (list as readonly unknown[])[i];
  }
  private write(list: unknown, i: number, v: unknown): void {
    const chain = this.chains.get(list);
    if (chain) chain.set(i, v);
    else (list as unknown[])[i] = v;
  }
  private chain(list: unknown, path: Path): Chain {
    let chain = this.chains.get(list);
    if (!chain) {
      chain = new Chain(list as unknown[], this.rowsOf(list, path));
      this.chains.set(list, chain);
    }
    return chain;
  }

  /** The container at an address that is there, as a copy of its own. */
  private open(at: At): object {
    let v = this.copy(this.root, []);
    this.root = v;
    at.forEach((step, n) => {
      const path = pathOf(at.slice(0, n + 1));
      let next: object;
      if (typeof step === 'string') {
        next = this.copy((v as Record<string, unknown>)[step], path);
        put(v, step, next);
      } else {
        const i = this.find(v, step, path.slice(0, -1));
        next = this.copy(this.read(v, i), path);
        this.write(v, i, next);
      }
      v = next;
    });
    return v;
  }
  private copy(v: unknown, path: Path): object {
    if (this.made.has(v)) return v as object;
    let out: object;
    if (isList(v)) {
      work.steps += v.length;
      out = v.slice();
      this.rows.set(out, this.rowsOf(v, path));
    } else {
      out = { ...(v as object) };
      work.steps += Object.keys(out).length;
    }
    this.made.add(out);
    return out;
  }

  /** The document as it is now. What is the same as in `was` is the object it was there. */
  done(was?: unknown): unknown {
    this.root = this.close(this.root, was, this.above);
    this.made.clear();
    this.rows.clear();
    this.chains.clear();
    return this.root;
  }
  private close(v: unknown, was: unknown, path: Path): unknown {
    if (!this.made.has(v)) return v;
    return Array.isArray(v)
      ? this.closeList(v, was, path)
      : this.closeRecord(v as Record<string, unknown>, was, path);
  }
  private closeList(v: unknown[], was: unknown, path: Path): unknown {
    const rows = this.chains.get(v)?.into(v) ?? (this.rows.get(v) as Rows);
    const old = isList(was) ? was : undefined;
    const oldRows = old && this.book.known(old, path);
    let same = old?.length === v.length;
    work.steps += v.length;
    for (let i = 0; i < v.length; i++) {
      if (this.made.has(v[i])) {
        const j = oldRows ? oldRows.find(rows.rowAt(i)) : -1;
        v[i] = this.close(v[i], j < 0 ? undefined : old?.[j], [...path, '*']);
      }
      same &&= Object.is(v[i], old?.[i]);
    }
    const out = same && old ? old : v;
    this.book.note(out, path, rows);
    return out;
  }
  private closeRecord(
    v: Record<string, unknown>,
    was: unknown,
    path: Path,
  ): unknown {
    const keys = Object.keys(v);
    const old = isRecord(was) ? was : undefined;
    const oldKeys = old && Object.keys(old);
    let same = oldKeys?.length === keys.length;
    work.steps += keys.length;
    keys.forEach((k, i) => {
      const before = old && hasOwnKey(old, k) ? old[k] : undefined;
      if (this.made.has(v[k]))
        put(v, k, this.close(v[k], before, [...path, k]));
      same &&= oldKeys?.[i] === k && Object.is(v[k], before);
    });
    return same ? old : v;
  }
}

/** One address in a document, and what changes on the way to it make of it. Copies nothing. */
export class Way {
  private readonly values: unknown[];
  constructor(
    root: unknown,
    private readonly at: At,
    private readonly book: Book,
  ) {
    this.values = [wrapped(root)];
    this.descend(0);
  }
  private descend(from: number): void {
    for (let i = from; i < this.at.length; i++) {
      const v = this.values[i];
      this.values[i + 1] = isThere(v)
        ? this.book.child(v, this.at, i)
        : undefined;
    }
  }
  /** Takes in a change whose target is the first `n` steps; false where it has no place. */
  apply(e: Edit, n: number): boolean {
    work.steps++;
    if (n) {
      const holder = this.values[n - 1];
      const step = this.at[n - 1];
      const isRow = typeof step !== 'string';
      if (!(isRow ? isList(holder) : isRecord(holder))) return false;
      if (isRow && this.values[n] === undefined && e.k !== 'insert')
        return e.k === 'remove' && 'key' in step;
      if (e.k === 'move') return true;
      if (e.k === 'set' || e.k === 'insert') this.values[n] = wrapped(e.v);
      else this.values[n] = isRow ? undefined : ABSENT;
    } else if (e.k === 'set') this.values[0] = wrapped(e.v);
    this.descend(n);
    return true;
  }
  value(n = this.at.length): unknown {
    return this.values[n];
  }
}

// ── which row is which ──────────────────────────────────────────────────────

/** Old rows times new ones between two known ones: past this they are paired in order. */
export const GAP = 1024;

/** How many fields two rows share. */
export const alikeness = (a: unknown, b: unknown): number => {
  if (!isRecord(a) || !isRecord(b)) return 0;
  const keys = Object.keys(a);
  work.steps += keys.length;
  return keys.filter((k) => hasOwnKey(b, k) && structEq(a[k], b[k])).length;
};

/** The same text for equal values. */
const print = (v: unknown): string => {
  work.steps++;
  if (isList(v)) return `[${v.map(print).join()}]`;
  if (isRecord(v))
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${print(v[k])}`)
      .join()}}`;
  if (typeof v === 'string') return JSON.stringify(v);
  return typeof v === 'number' || typeof v === 'boolean' ? String(v) : typeof v;
};

/**
 * Which row of `from` each row of `to` is, -1 for a new one: by a key both hold once; equal at its
 * place; equal elsewhere; then the changed rows between two known ones: as many as there were in
 * order, where `alike` lets them, and otherwise those that share a field, the most alike first.
 */
export const followed = (
  from: readonly unknown[],
  to: readonly unknown[],
  fromKeys: readonly unknown[] | undefined,
  toKeys: readonly unknown[] | undefined,
  alike: (a: unknown, b: unknown) => boolean = () => true,
): number[] => {
  const out: number[] = new Array(to.length).fill(-1);
  const free = new Set(from.keys());
  work.steps += from.length + to.length;
  const take = (i: number, j: number): void => {
    out[i] = j;
    free.delete(j);
  };
  const [old, now] = [placesOf(fromKeys), placesOf(toKeys)];
  const told = (places: Places, keys: typeof toKeys, i: number): boolean =>
    alone(places, keys?.[i]) >= 0;
  toKeys?.forEach((k, i) => {
    const j = told(now, toKeys, i) ? alone(old, k) : -1;
    if (j >= 0) take(i, j);
  });
  const may = (i: number, j: number): boolean =>
    out[i] < 0 &&
    free.has(j) &&
    !(told(now, toKeys, i) && told(old, fromKeys, j));
  to.forEach((v, i) => {
    if (may(i, i) && structEq(v, from[i])) take(i, i);
  });
  if (free.size && out.includes(-1)) {
    const equal = new Map<string, number[]>();
    for (const j of free) {
      const p = print(from[j]);
      const met = equal.get(p);
      if (met) met.push(j);
      else equal.set(p, [j]);
    }
    to.forEach((v, i) => {
      if (out[i] >= 0) return;
      const list = equal.get(print(v)) ?? [];
      const n = list.findIndex((j) => may(i, j) && structEq(v, from[j]));
      if (n >= 0) take(i, list.splice(n, 1)[0]);
    });
  }
  const like = (i: number, j: number): number =>
    may(i, j) ? alikeness(from[j], to[i]) : 0;
  const pair = (i: number, end: number, j: number, right: number): void => {
    if ((end - i) * (right - j) > GAP) {
      for (let k = 0; i + k < end && j + k < right; k++)
        if (like(i + k, j + k)) take(i + k, j + k);
      return;
    }
    let [most, x, y] = [0, -1, -1];
    for (let a = i; a < end; a++)
      for (let b = j; b < right; b++) {
        const n = like(a, b);
        if (n > most) [most, x, y] = [n, a, b];
      }
    if (!most) return;
    take(x, y);
    pair(i, x, j, y);
    pair(x + 1, end, y + 1, right);
  };
  const inOrder = (i: number, j: number, n: number): void => {
    for (let k = 0; k < n; k++)
      if (!may(i + k, j + k) || !alike(from[j + k], to[i + k])) return;
    for (let k = 0; k < n; k++) take(i + k, j + k);
  };
  for (let i = 0; i < to.length; i++) {
    if (out[i] >= 0) continue;
    let end = i;
    while (end < to.length && out[end] < 0) end++;
    const left = (i ? out[i - 1] : -1) + 1;
    const right = end < to.length ? out[end] : from.length;
    if (right - left === end - i) inOrder(i, left, end - i);
    else if (right > left) pair(i, end, left, right);
    i = end;
  }
  return out;
};

/** The first place in a list where `is` holds, which holds from some place on. */
const firstWhere = <T>(list: readonly T[], is: (x: T) => boolean): number => {
  let [lo, hi] = [0, list.length];
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (is(list[mid])) hi = mid;
    else lo = mid + 1;
  }
  return lo;
};

/** The members that keep their order: a longest rising run. */
export const rising = (xs: readonly number[]): Set<number> => {
  // per length, the members such a run can end in: the later, the smaller
  const ends: number[][] = [];
  const before = new Map<number, number | undefined>();
  for (const x of xs) {
    const n = firstWhere(ends, (list) => list[list.length - 1] >= x);
    const shorter = ends[n - 1];
    before.set(x, shorter?.[firstWhere(shorter, (y) => y < x)]);
    (ends[n] ??= []).push(x);
  }
  work.steps += xs.length;
  const out = new Set<number>();
  let x = ends[ends.length - 1]?.[0];
  while (x !== undefined) {
    out.add(x);
    x = before.get(x) as number;
  }
  return out;
};

/** The rows a change of an array moved: those that were there and did not keep their order. */
export const movedRows = (
  is: readonly number[],
): { readonly still: Set<number>; readonly moved: readonly number[] } => {
  const kept = is.filter((j) => j >= 0);
  const still = rising(kept);
  return { still, moved: kept.filter((j) => !still.has(j)) };
};

// ── a write, read as changes ────────────────────────────────────────────────

/** What a write is read against, of the work of others. */
export type Others = {
  /** A place without what others hold there; nothing where they hold nothing. */
  readonly without: (at: At) => { readonly v: unknown } | undefined;
  /**
   * Whether a row came in with a rename held in its list: the settled document may have another one
   * under its key, then or later.
   */
  readonly isSince: (at: At, row: { readonly name: number }) => boolean;
};
type Out<K> = { readonly k: K; readonly was: unknown; readonly clean: unknown };

/** Whether `now` holds a value that is in `was` and not in `clean`, and that was not there before. */
const carries = (
  was: unknown,
  clean: unknown,
  now: unknown,
  had: unknown,
): boolean => {
  if (!isThere(was) || !isThere(now) || structEq(was, clean)) return false;
  const at = (v: unknown, k: string): unknown =>
    isRecord(v) && hasOwnKey(v, k) ? v[k] : ABSENT;
  if (isRecord(was) && isRecord(now) && Object.keys(was).length)
    return Object.keys(was).some((k) =>
      carries(was[k], at(clean, k), at(now, k), at(had, k)),
    );
  if (isList(was) && isList(now) && was.length) {
    const has = (list: unknown, v: unknown) =>
      isList(list) && list.some((x) => structEq(x, v));
    return was.some((v) => !has(clean, v) && has(now, v) && !has(had, v));
  }
  return structEq(was, now) && !structEq(now, had);
};

/** What one write changed, and whether the arrays in it can be shown as they were written. */
export class Reading {
  readonly edits: Edit[] = [];
  asWritten = true;
  constructor(
    private readonly book: Book,
    private readonly others: Others,
    shown: unknown,
    next: unknown,
    /** The node written, rows by index. */
    path: readonly PropertyKey[],
  ) {
    this.write(shown, next, path);
  }

  private write(s: unknown, n: unknown, path: readonly PropertyKey[]): void {
    const at: Step[] = [];
    for (const step of path) {
      if (isList(s) && isList(n)) {
        const i = Number(step);
        if (s.length !== n.length || !(i < s.length)) break;
        const rows = this.book.rows(s, pathOf(at));
        this.shows(n, pathOf(at), rows);
        at.push(this.rowAt(rows, i, at));
        [s, n] = [s[i], n[i]];
      } else if (isRecord(s) && isRecord(n)) {
        const key = String(step);
        const [had, has] = [hasOwnKey(s, key), hasOwnKey(n, key)];
        at.push(key);
        if (!has && had) this.edits.push({ k: 'delete', at });
        if (has && !had) this.set(at, n[key]);
        if (!has || !had) return;
        [s, n] = [s[key], n[key]];
      } else break;
    }
    // written through the store at a leaf: a write also when the value is the one shown
    const atLeaf = path.length > 0 && at.length === path.length;
    if (atLeaf && !isContainer(s) && !isContainer(n)) this.set(at, n);
    else this.read(s, n, at);
  }
  private set(at: At, v: unknown): void {
    this.edits.push({ k: 'set', at, v: this.own(v) });
  }
  private own(v: unknown): unknown {
    const own = this.book.own(v);
    if (!Object.is(own, v)) this.asWritten = false;
    return own;
  }
  private shows(list: readonly unknown[], path: Path, rows: Rows): void {
    if (this.book.known(list, path) === rows) return;
    if (this.book.isKnown(list) || !rows.isPlain()) this.asWritten = false;
    else this.book.note(list, path, rows);
  }

  private read(s: unknown, n: unknown, at: At): void {
    if (Object.is(s, n)) return;
    if (isRecord(s) && isRecord(n)) {
      const keys = Object.keys(n);
      work.steps += keys.length;
      const out = Object.keys(s).filter((k) => !hasOwnKey(n, k));
      const gone = this.gone(out, (k) => [s[k], [...at, k]]);
      const from = new Map<string, string>();
      for (const k of gone.length ? keys : []) {
        const one = this.carried(gone, n[k], hasOwnKey(s, k) ? s[k] : ABSENT);
        if (one !== undefined) from.set(k, one);
      }
      const renamed = new Set(from.values());
      for (const k of out)
        if (!renamed.has(k)) this.edits.push({ k: 'delete', at: [...at, k] });
      for (const [to, k] of from) {
        this.edits.push({ k: 'rename', at: [...at, k], to });
        this.read(s[k], n[to], [...at, to]);
      }
      for (const k of keys)
        if (from.has(k)) continue;
        else if (!hasOwnKey(s, k)) this.set([...at, k], n[k]);
        else if (!Object.is(s[k], n[k])) this.read(s[k], n[k], [...at, k]);
    } else if (isList(s) && isList(n)) this.readRows(s, n, at);
    else if (!structEq(s, n)) this.set(at, n);
  }
  /** What goes out with something that others hold in it. */
  private gone<K>(
    out: readonly K[],
    place: (k: K) => readonly [unknown, At],
  ): Out<K>[] {
    return out.flatMap((k) => {
      const [was, at] = place(k);
      const clean = this.others.without(at);
      return clean && !structEq(was, clean.v)
        ? [{ k, was, clean: clean.v }]
        : [];
    });
  }
  /** Which of those a value is, under another key: the most alike, taken out of the list. */
  private carried<K>(
    gone: Out<K>[],
    now: unknown,
    had: unknown,
  ): K | undefined {
    let [best, most] = [-1, -1];
    gone.forEach(({ was, clean }, i) => {
      if (!carries(was, clean, now, had)) return;
      const n = alikeness(was, now);
      if (n > most) [best, most] = [i, n];
    });
    if (best < 0) return undefined;
    this.asWritten = false;
    return gone.splice(best, 1)[0].k;
  }
  private rowAt(rows: Rows, i: number, at: At): RowAt {
    const row = { name: rows.names[i] };
    return this.others.isSince(at, row) ? row : rows.rowAt(i);
  }
  private readRows(s: readonly unknown[], n: readonly unknown[], at: At): void {
    const { book, edits } = this;
    const path = pathOf(at);
    const rows = book.rows(s, path);
    const keys = book.keysOf(n, path);
    const is = followed(s, n, book.keysOf(s, path), keys);
    const row = (j: number): RowAt => this.rowAt(rows, j, at);
    let met = new Set(is);
    const out = [...s.keys()].filter((j) => !met.has(j));
    const gone = this.gone(
      out.filter((j) => rows.keys?.[j] !== undefined),
      (j) => [s[j], [...at, row(j)]],
    );
    const renamed = new Set<number>();
    for (const [i, v] of gone.length ? n.entries() : []) {
      const one = this.carried(gone, v, is[i] < 0 ? ABSENT : s[is[i]]);
      if (one === undefined) continue;
      is[i] = one;
      renamed.add(i);
    }
    if (renamed.size) met = new Set(is);
    s.forEach((_, j) => {
      if (!met.has(j)) edits.push({ k: 'remove', at: [...at, row(j)] });
    });
    const inside = (i: number): void =>
      this.read(s[is[i]], n[i], [...at, row(is[i])]);
    renamed.forEach(inside);
    const { still } = movedRows(is);
    const names = is.map((j) => (j < 0 ? book.name() : rows.names[j]));
    const order = new Order(rows, is, names);
    const lastKept = is.findLastIndex((j) => still.has(j));
    is.forEach((j, i) => {
      if (still.has(j)) return;
      const last = i > lastKept;
      const to = { order: last || !i ? Order.NONE : order, n: i, last };
      if (j >= 0) edits.push({ k: 'move', at, row: row(j), to });
      else
        edits.push({ k: 'insert', at, name: names[i], v: this.own(n[i]), to });
    });
    is.forEach((j, i) => {
      if (j >= 0 && !renamed.has(i)) inside(i);
    });
    const now = keys && is.map((j, i) => (j < 0 ? keys[i] : rows.keys?.[j]));
    this.shows(n, path, new Rows(names, now));
  }
}

// ── the settled document moves ──────────────────────────────────────────────

type Gone = { readonly was: unknown; readonly name: number };

/** Keeps the rows that held changes speak of known, from one settled document to the next. */
export class Follower {
  /** Rows that are not there now, by where they were: one that comes back is the same row. */
  private readonly away = new Map<string, Gone[]>();
  /** The rows of each settled array, told by the keys it holds itself. */
  private settled = new WeakMap<object, Rows>();
  constructor(private readonly book: Book) {}

  clear(): void {
    this.away.clear();
    this.settled = new WeakMap();
  }
  follow(from: unknown, to: unknown, addresses: Iterable<At>): void {
    const done = new Set<unknown>();
    for (const at of addresses) {
      let [s, n] = [from, to];
      for (let i = 0; i <= at.length; i++) {
        const path = pathOf(at.slice(0, i));
        const old = isList(s) ? this.book.known(s, path) : undefined;
        if (isList(n) && !done.has(n)) {
          done.add(n);
          this.pair(s, n, path, old);
        }
        const step = at[i];
        work.steps++;
        if (typeof step === 'string') {
          if (!isRecord(n) || !hasOwnKey(n, step)) break;
          n = n[step];
          s = isRecord(s) && hasOwnKey(s, step) ? s[step] : undefined;
        } else {
          if (!step || !old || !isList(s) || !isList(n)) break;
          const j = old.find(step);
          const name = old.names[j];
          const k = j < 0 ? j : this.book.rows(n, path).find({ name });
          if (k < 0) break;
          [s, n] = [s[j], n[k]];
        }
      }
    }
  }
  private pair(
    s: unknown,
    n: readonly unknown[],
    path: Path,
    old: Rows | undefined,
  ): void {
    if (s === n && old && this.settled.get(n) === old) return;
    const from = old && isList(s) ? s : [];
    const keys = this.book.keysOf(n, path);
    const likes = (a: unknown, b: unknown) => alikeness(a, b) > 0;
    const is =
      s === n && old
        ? n.map((_, i) => i)
        : followed(from, n, this.book.keysOf(from, path), keys, likes);
    const names = is.map((j, i) =>
      j < 0 ? this.back(path, i, n[i]) : (old as Rows).names[j],
    );
    const met = new Set(is);
    from.forEach((was, j) => {
      if (met.has(j) || !old || 'key' in old.rowAt(j)) return;
      const where = JSON.stringify([path, j]);
      const gone = this.away.get(where);
      const one = { was, name: old.names[j] };
      if (gone) gone.push(one);
      else this.away.set(where, [one]);
    });
    const rows = new Rows(names, keys);
    this.settled.set(n, rows);
    this.book.note(n, path, rows);
  }
  private back(path: Path, i: number, v: unknown): number {
    const gone = this.away.size && this.away.get(JSON.stringify([path, i]));
    const n = gone ? gone.findIndex((g) => structEq(g.was, v)) : -1;
    return gone && n >= 0 ? gone.splice(n, 1)[0].name : this.book.name();
  }
}
