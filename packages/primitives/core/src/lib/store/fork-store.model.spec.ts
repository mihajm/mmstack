/**
 * The real `forkStore` in random histories, against a plain list of edits: each edit is a path and
 * a value, and what the fork shows is the base with the list written in, one edit after the other.
 *
 * Three alphabets:
 *  - free: any plain value anywhere, from the fork and from the base, with commits, discards,
 *    rebases and reads;
 *  - alone: the same, and a transaction that writes, discards and rebases in several slices and
 *    then aborts, while only the base is written by others: the list is as it was before;
 *  - beside: a transaction and others write, commit, discard and rebase the same fork in turn, and
 *    the transaction aborts: at each leaf the last thing done by the others stands.
 *
 * NON-COVERAGE: in `beside` every written value is a new one and no write changes a shape. An abort
 * goes by the difference another writer made, so a value it wrote that equals what was there is no
 * difference, and a field it wrote in a record the transaction made stays with that record. A
 * rebase that ends an edit of an open transaction, as the base shows it already, is not in there.
 * Two transactions, a synced base and the other strategies are in `fork-store.synced.spec.ts` and
 * `fork-intent.model.transcription.spec.ts`.
 */
import { TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';
import { createTransaction } from '../concurrent/transaction';
import { createFork } from './fork-store';
import { store } from './store';

type Plain = any;
type Rand = () => number;
type ListEdit = { readonly path: readonly string[]; readonly value: Plain };

/** Two seconds each on a laptop; the default budget is for unit tests. */
const TIMEOUT_MS = 60_000;

const GONE = Symbol('gone');

const seeded = (seed: number): Rand => {
  let s = seed;
  return () => {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    return s / 0x7fffffff;
  };
};
const below = (r: Rand, n: number) => Math.floor(r() * n);
const isRecord = (v: Plain): v is Record<string, Plain> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
/** The value as text, `undefined` told from a key that is not there, the order of keys left out. */
const text = (v: Plain): string =>
  JSON.stringify([v], (_key, x) =>
    x === undefined
      ? '<undefined>'
      : isRecord(x)
        ? Object.fromEntries(
            Object.keys(x)
              .sort()
              .map((k) => [k, x[k]]),
          )
        : x,
  );

const showList = (base: Plain, list: readonly ListEdit[]): Plain => {
  const root = structuredClone(base);
  for (const { path, value } of list) {
    let at: Plain = root;
    for (const key of path.slice(0, -1))
      at = isRecord(at) && Object.hasOwn(at, key) ? at[key] : undefined;
    if (!isRecord(at)) continue;
    const key = path[path.length - 1];
    if (value === GONE) delete at[key];
    else at[key] = structuredClone(value);
  }
  return root;
};

const listOf = (
  from: Plain,
  to: Plain,
  path: readonly string[] = [],
): ListEdit[] => {
  if (!isRecord(from) || !isRecord(to))
    return text(from) === text(to) ? [] : [{ path, value: to }];
  return [...new Set([...Object.keys(from), ...Object.keys(to)])].flatMap(
    (key) =>
      !Object.hasOwn(to, key)
        ? [{ path: [...path, key], value: GONE }]
        : !Object.hasOwn(from, key)
          ? [{ path: [...path, key], value: to[key] }]
          : listOf(from[key], to[key], [...path, key]),
  );
};

const KEYS = ['a', 'b', '1', 'c'];
const anyValue = (r: Rand, depth = 0): Plain => {
  const x = r();
  if (x < 0.45 || depth > 1) return below(r, 3);
  if (x < 0.5) return undefined;
  if (x < 0.55) return null;
  if (x < 0.65) return [below(r, 2)];
  return anyRecord(r, depth);
};
const anyRecord = (r: Rand, depth = 0): Plain =>
  Object.fromEntries(
    KEYS.filter(() => r() < 0.5).map((k) => [k, anyValue(r, depth + 1)]),
  );
const changed = (r: Rand, v: Plain, depth = 0): Plain => {
  if (!isRecord(v) || r() < 0.12)
    return depth ? anyValue(r, depth) : anyRecord(r);
  const key = KEYS[below(r, KEYS.length)];
  if (r() < 0.2) {
    const { [key]: _, ...rest } = v;
    return rest;
  }
  return {
    ...v,
    [key]:
      Object.hasOwn(v, key) && r() < 0.6
        ? changed(r, v[key], depth + 1)
        : anyValue(r, 1),
  };
};

const forkOf = (value: Plain) =>
  TestBed.runInInjectionContext(() => {
    const base = store<Plain>(structuredClone(value)) as Plain;
    return { base, fork: createFork<Plain>(base) };
  });

describe('a fork against a list of edits', () => {
  it(
    'free: writes of both sides, commits, discards, rebases and reads',
    () => {
      for (let seed = 1; seed <= 5000; seed++) {
        const r = seeded(seed * 7919);
        const { base, fork } = forkOf(anyRecord(r));
        let list: ListEdit[] = [];
        const log: string[] = [text(base())];
        for (let step = 0; step < 9; step++) {
          const x = r();
          const shown = showList(base(), list);
          if (x < 0.4) {
            const next = changed(r, shown);
            log.push(`fork ${text(next)}`);
            fork.store.set(structuredClone(next));
            list.push(...listOf(shown, next));
          } else if (x < 0.75) {
            const next = changed(r, base());
            log.push(`base ${text(next)}`);
            base.set(structuredClone(next));
          } else if (x < 0.81) {
            log.push('commit');
            fork.commit();
            list = [];
            expect(text(base()), log.join(' | ')).toBe(text(shown));
          } else if (x < 0.85) {
            log.push('discard');
            fork.discard();
            list = [];
          } else if (x < 0.92) {
            log.push('rebase');
            fork.rebase();
            list = listOf(base(), shown);
          } else fork.store();
          if (r() < 0.6 || step === 8)
            expect(text(fork.store()), log.join(' | ')).toBe(
              text(showList(base(), list)),
            );
        }
      }
    },
    TIMEOUT_MS,
  );

  it(
    'alone: a transaction that aborts leaves the list as it was',
    () => {
      for (let seed = 1; seed <= 4000; seed++) {
        const r = seeded(seed * 104729);
        const { base, fork } = forkOf(anyRecord(r));
        const list: ListEdit[] = [];
        const log: string[] = [text(base())];
        const write = (into: (fn: () => void) => void) => {
          const was = fork.store();
          const next = changed(r, was);
          log.push(text(next));
          into(() => fork.store.set(structuredClone(next)));
          return listOf(was, next);
        };
        for (let i = below(r, 3); i > 0; i--) list.push(...write((fn) => fn()));
        const tx = createTransaction();
        log.push('open');
        for (let i = 0; i < 5; i++) {
          const x = r();
          if (x < 0.5) write((fn) => tx.enter(fn));
          else if (x < 0.8) {
            const next = changed(r, base());
            log.push(`base ${text(next)}`);
            base.set(structuredClone(next));
          } else {
            log.push(x < 0.9 ? 'discard' : 'rebase');
            tx.enter(() => (x < 0.9 ? fork.discard() : fork.rebase()));
          }
        }
        tx.restore();
        expect(text(fork.store()), log.join(' | ')).toBe(
          text(showList(base(), list)),
        );
      }
    },
    TIMEOUT_MS,
  );

  it(
    'beside: at each leaf an abort leaves the last thing the others did',
    () => {
      /** Who did what at a leaf, in turn. `undefined` is an edit that ended. */
      type Leaf = { readonly mine: boolean; readonly value?: number }[];
      const LEAVES = ['x', 'r.p', 'r.q', 'k.m', 'k.n'] as const;
      const last = (leaf: Leaf, others: boolean) =>
        leaf.filter((did) => !others || !did.mine).at(-1)?.value;

      for (let seed = 1; seed <= 5000; seed++) {
        const r = seeded(seed * 15485863);
        // the record `k` is in the base, or one edit of the fork that nothing sends
        const isAdded = seed % 2 === 0;
        // who may end edits: both in one history could write and end one unseen between two slices
        const mayEnd = r() < 0.5;
        const record = { m: 0, n: 0 };
        const { base, fork } = forkOf({
          x: 0,
          r: { p: 0, q: 0 },
          ...(isAdded ? {} : { k: record }),
        });
        if (isAdded) fork.store['k'].set(record);
        const inBase = LEAVES.map((): Leaf => [{ mine: false, value: 0 }]);
        const inFork = LEAVES.map((key): Leaf =>
          isAdded && key[0] === 'k' ? [{ mine: false, value: 0 }] : [],
        );
        const nodeOf = (root: Plain, i: number) =>
          LEAVES[i].split('.').reduce((node, key) => node[key], root);
        const want = (others: boolean) =>
          LEAVES.map(
            (_, i) => last(inFork[i], others) ?? last(inBase[i], others),
          );
        const shownNow = () => LEAVES.map((_, i) => nodeOf(fork.store, i)());
        const log: string[] = [isAdded ? 'k in the fork' : 'k in the base'];

        const tx = createTransaction();
        for (let step = 1; step <= 9; step++) {
          const mine = r() < 0.5;
          const by = (fn: () => void) => (mine ? tx.enter(fn) : fn());
          const x = r();
          const i = below(r, LEAVES.length);
          if (x < 0.65) {
            log.push(`${mine ? 'tx' : '--'} ${LEAVES[i]}=${step}`);
            by(() => nodeOf(fork.store, i).set(step));
            inFork[i].push({ mine, value: step });
          } else if (x < 0.75) {
            if (isAdded && LEAVES[i][0] === 'k') continue;
            log.push(`${mine ? 'tx' : '--'} base ${LEAVES[i]}=${step}`);
            by(() => nodeOf(base, i).set(step));
            inBase[i].push({ mine, value: step });
          } else if (x < 0.85) {
            log.push(`${mine ? 'tx' : '--'} rebase`);
            by(() => fork.rebase());
          } else if (!isAdded && mine === mayEnd) {
            const isCommit = x < 0.93;
            log.push(
              `${mine ? 'tx' : '--'} ${isCommit ? 'commit' : 'discard'}`,
            );
            by(() => (isCommit ? fork.commit() : fork.discard()));
            inFork.forEach((leaf, at) => {
              const value = last(leaf, false);
              if (value === undefined) return;
              if (isCommit) inBase[at].push({ mine, value });
              leaf.push({ mine });
            });
          }
          expect(shownNow(), log.join(' | ')).toEqual(want(false));
        }
        tx.restore();
        expect(shownNow(), `${log.join(' | ')} | abort`).toEqual(want(true));
      }
    },
    TIMEOUT_MS,
  );
});
