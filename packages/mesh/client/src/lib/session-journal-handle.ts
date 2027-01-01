import type {
  Journal,
  JournalOptions,
  JournalTip,
} from '@mmstack/primitives/core';
import {
  foldJournal,
  INITIAL_JOURNAL_STATE,
  isJournalRecord,
  isJournalState,
  type JournalRecord,
  type JournalState,
} from './session-journal';

/** The options a mesh client's journal is created with: its fold, initial state and readers. */
export const SESSION_JOURNAL_OPTIONS: JournalOptions<
  JournalRecord,
  JournalState
> = {
  fold: foldJournal,
  initial: INITIAL_JOURNAL_STATE,
  isRecord: isJournalRecord,
  isState: isJournalState,
};

/**
 * Why a session's journal stopped taking records: another journal took the place it claimed
 * (`'moved'`), its sequence numbers ran out (`'exhausted'`), storage failed or the outcome of a write
 * is not known (`'storage'`, with the reason), or its clear is stored (`'cleared'`).
 */
export type SessionJournalEnd =
  | { readonly kind: 'storage'; readonly reason: string }
  | { readonly kind: 'moved' }
  | { readonly kind: 'exhausted' }
  | { readonly kind: 'cleared' };

/**
 * The one way a mesh session reaches its journal. `state()` is the fold of everything submitted in
 * this boot on top of what was on storage at load; `durable()` is that fold up to the last group
 * announced as landed.
 */
export type SessionJournal = {
  /** The fold of every record submitted so far: a record counts from the moment it is submitted. */
  state(): JournalState;
  /**
   * The fold of what was on storage at load and of every group announced as landed since. It moves
   * with `landed()`, one group at a time, so it never shows a later group of a batch that is on
   * storage but not yet announced.
   */
  durable(): JournalState;
  /**
   * Folds one group into `state()` at once and records it as one group. Resolves when the group is on
   * storage; groups land, and their continuations run, in the order they were submitted. Returns null,
   * recording nothing, once the journal has ended, while it clears and after `close()`. A group that
   * cannot be folded is not recorded and ends the journal as a storage failure with the fold's reason;
   * so is a group holding a record the journal would refuse to read back at the next load, and the
   * reason names that record.
   */
  submit(group: readonly JournalRecord[]): Promise<void> | null;
  /**
   * Folds a record into `state()` ahead of the group it will be submitted in; `submit` then does not
   * fold it a second time, and `durable()` gets it with that group. Records nothing, and tells nobody.
   */
  stage(record: JournalRecord): void;
  /** Whether a submitted `write` or `seed` record has not landed yet. */
  ownUnlanded(): boolean;
  /** Whether any submitted group has not landed yet. */
  inFlight(): boolean;
  /** How many groups have been submitted: a group's number is this count right after its submission. */
  submitted(): number;
  /**
   * How many groups have landed. It rises before the landing is announced through `onChange`, so a
   * group numbered n is on storage once this has reached n.
   */
  landed(): number;
  /**
   * How many submitted groups are in the journal's hands, neither landed nor rejected. It falls to
   * zero at `close()` and at the ending, before the ending is announced.
   */
  storing(): number;
  /** Why the journal stopped taking records, or null while it takes them. The first ending stands. */
  ended(): SessionJournalEnd | null;
  /** Whether `clear()` was called and the journal has neither ended nor been closed since. */
  clearing(): boolean;
  /** Called once, when the journal ends. */
  onEnd(cb: (end: SessionJournalEnd) => void): () => void;
  /**
   * Called after every submission, every landing, every group dropped by a clear, and the ending;
   * never after `close()`.
   */
  onChange(cb: () => void): () => void;
  /**
   * Discards the journal: from the call no group is taken, and the journal ends `'cleared'` once the
   * wipe is on storage. The promise resolves then, and rejects when the wipe is refused, its outcome
   * is not known, or the journal is closed first. Until it resolves a crash leaves storage as it was.
   * A second call returns the first call's promise.
   */
  clear(): Promise<void>;
  /**
   * Stops the journal at once: no group is taken from the call, nothing more is announced, and
   * `storing()` is zero. A group already in storage's hands may still be stored.
   */
  close(): void;
  /** The journal's position: the last batch it loaded or was told is stored. */
  tip(): JournalTip | null;
};

const holdsOwnEnvelope = (r: JournalRecord): boolean =>
  r.k === 'write' || r.k === 'seed';

const describe = (r: unknown): string => {
  try {
    return JSON.stringify(r, (_k, v: unknown) =>
      typeof v === 'number' && !Number.isFinite(v) ? String(v) : v,
    );
  } catch {
    return String(r);
  }
};

const reasonOf = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

// what a reason the journal gives means for the session; null for a stop the session asked for
const endOf = (reason: string): SessionJournalEnd | null => {
  if (reason === 'closed' || reason === 'cleared') return null;
  if (reason === 'moved') return { kind: 'moved' };
  if (reason === 'exhausted') return { kind: 'exhausted' };
  return { kind: 'storage', reason };
};

/** Wraps a journal the caller has created with {@link SESSION_JOURNAL_OPTIONS} and loaded. */
export function sessionJournal(
  journal: Journal<JournalRecord, JournalState>,
): SessionJournal {
  let mem = journal.durable();
  let dur = mem;
  let unlandedOwn = 0;
  let unlanded = 0;
  let submittedCount = 0;
  let landedCount = 0;
  let end: SessionJournalEnd | null = null;
  let closed = false;
  let wipe: Promise<void> | null = null;
  // the groups in the journal's hands; emptied at once by a close and by the ending
  const holding = new Set<number>();
  const endCbs = new Set<(end: SessionJournalEnd) => void>();
  const changeCbs = new Set<() => void>();

  // folded into `mem` already, and in no group yet
  const staged = new Set<JournalRecord>();

  const quiet = (): boolean => closed || end !== null;

  const changed = (): void => {
    for (const cb of [...changeCbs]) cb();
  };

  const finish = (next: SessionJournalEnd): void => {
    if (quiet()) return;
    end = next;
    holding.clear();
    for (const cb of [...endCbs]) cb(next);
    changed();
  };

  const failedNow = (): boolean => {
    const why = journal.failed();
    const next = why === null ? null : endOf(why);
    if (next) finish(next);
    return end !== null;
  };

  // a stop no promise of this handle will announce: the journal's own compaction, with nothing in hand
  journal.onEnd((reason) => {
    const next = endOf(reason);
    if (next && holding.size === 0 && !wipe) finish(next);
  });

  return {
    state: () => mem,
    durable: () => dur,
    stage: (record) => {
      // a record that cannot be read back or folded ends the journal at its submission
      if (quiet() || wipe || !isJournalRecord(record)) return;
      try {
        mem = foldJournal(mem, record);
        staged.add(record);
      } catch {
        // the submission folds it again, and gives the reason
      }
    },
    submit: (group) => {
      if (quiet() || wipe || failedNow()) return null;
      const unreadable = group.find((r) => !isJournalRecord(r));
      if (unreadable !== undefined) {
        finish({
          kind: 'storage',
          reason: `a record the journal could not read back: ${describe(unreadable)}`,
        });
        return null;
      }
      let next = mem;
      try {
        for (const r of group)
          if (!staged.delete(r)) next = foldJournal(next, r);
      } catch (e) {
        finish({ kind: 'storage', reason: reasonOf(e) });
        return null;
      }
      mem = next;
      // a state that holds records of no group yet is not what storage will hold
      const after = staged.size ? null : next;
      const own = group.some(holdsOwnEnvelope);
      if (own) unlandedOwn++;
      unlanded++;
      const n = ++submittedCount;
      holding.add(n);
      const landed = journal.record(group).then(
        () => {
          if (quiet()) return;
          holding.delete(n);
          if (own) unlandedOwn--;
          unlanded--;
          dur = after ?? group.reduce(foldJournal, dur);
          landedCount++;
          changed();
        },
        (e: unknown) => {
          const had = holding.delete(n);
          const why = endOf(reasonOf(e));
          if (why) finish(why);
          else if (had && !quiet()) changed();
          throw e;
        },
      );
      changed();
      return landed;
    },
    ownUnlanded: () => unlandedOwn > 0,
    inFlight: () => unlanded > 0,
    submitted: () => submittedCount,
    landed: () => landedCount,
    storing: () => holding.size,
    ended: () => end,
    clearing: () => wipe !== null && !quiet(),
    onEnd: (cb) => {
      endCbs.add(cb);
      return () => endCbs.delete(cb);
    },
    onChange: (cb) => {
      changeCbs.add(cb);
      return () => changeCbs.delete(cb);
    },
    clear: () => {
      if (wipe) return wipe;
      const p = journal.clear();
      wipe = p;
      p.then(
        () => finish({ kind: 'cleared' }),
        (e: unknown) => {
          const why = endOf(reasonOf(e));
          if (why) finish(why);
        },
      );
      return p;
    },
    close: () => {
      if (closed) return;
      closed = true;
      holding.clear();
      journal.close();
    },
    tip: () => journal.tip(),
  };
}
