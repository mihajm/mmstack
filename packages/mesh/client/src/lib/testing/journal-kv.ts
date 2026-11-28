import {
  createJournal,
  journalStore,
  storeJournalPort,
  type AsyncStore,
  type JournalStore,
} from '@mmstack/primitives/core';

import type { JournalRecord, JournalState } from '../session-journal';
import { SESSION_JOURNAL_OPTIONS } from '../session-journal-handle';

const isThenable = (v: unknown): v is PromiseLike<unknown> =>
  typeof (v as { then?: unknown } | null)?.then === 'function';

// A JournalStore over a store of get/set/del shape: a claim is a read (the store's own, or `peek`
// when a test counts the store's reads), then the store's write of the updater's result. Over a
// synchronous read the two run in one step, so a claim is atomic, as IndexedDB's transaction is;
// over an asynchronous one the test owns the interleaving.
export function kvJournalStore(
  kv: AsyncStore,
  peek: (key: string) => unknown = (k) => kv.get(k),
): JournalStore {
  return journalStore({
    get: (k) => kv.get(k),
    update: (k, f) => {
      const old = peek(k);
      if (isThenable(old))
        return Promise.resolve(old).then((o) =>
          kv.set(k, structuredClone(f(o))),
        );
      return kv.set(k, structuredClone(f(old)));
    },
    del: (k) => kv.del(k),
  });
}

// A JournalStore held in a map; the map is the storage a test reads.
export function mapJournalStore(backing: Map<string, unknown>): JournalStore {
  return kvJournalStore({
    get: (k) => backing.get(k),
    set: (k, v) => void backing.set(k, v),
    del: (k) => void backing.delete(k),
  });
}

// The session journal stored under `key` in a map, loaded from a copy so the map is untouched.
export async function loadStored(backing: Map<string, unknown>, key: string) {
  const copy = new Map(structuredClone([...backing]));
  const j = createJournal<JournalRecord, JournalState>(
    storeJournalPort(mapJournalStore(copy), key),
    { ...SESSION_JOURNAL_OPTIONS, compactAfter: Infinity },
  );
  try {
    return await j.load();
  } finally {
    j.close();
  }
}

// The records of the stored tail under `key` (what is above the snapshot and what it covers alike).
export function storedRecords(
  backing: Map<string, unknown>,
  key: string,
): JournalRecord[] {
  const log = backing.get(key + ':log') as
    | { value: { batches: { records?: JournalRecord[] }[] } }
    | undefined;
  return (log?.value.batches ?? []).flatMap((b) => b.records ?? []);
}

// Writes one batch above the stored tail under `key` in a map, unchecked, as a damaged or older
// writer could have left it: the journal itself refuses at the call what it would not read back.
export function plantBatch(
  backing: Map<string, unknown>,
  key: string,
  records: readonly unknown[],
  inst = 'planted',
): void {
  const log = backing.get(key + ':log') as
    | { rank: number; value: { v: number; batches: unknown[] } }
    | undefined;
  const rank = (log?.rank ?? 0) + 1;
  backing.set(key + ':log', {
    rank,
    value: {
      v: log?.value.v ?? 2,
      batches: [
        ...structuredClone(log?.value.batches ?? []),
        { seq: rank, inst, records: structuredClone(records) },
      ],
    },
  });
}
