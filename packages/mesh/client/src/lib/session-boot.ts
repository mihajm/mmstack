import type { OpPolicy } from '@mmstack/mesh-protocol';
import {
  createJournal,
  diffOps,
  memoryJournalPort,
  storeJournalPort,
  type DiffOpsOptions,
  type DotFrontier,
  type Journal,
  type JournalStore,
  type JournalTip,
  type OpEnvelope,
  type OpSync,
  type StoreOp,
} from '@mmstack/primitives/core';
import {
  heldConflicts,
  pendingEnvelopes,
  restoreInput,
  type JournalRecord,
  type JournalState,
} from './session-journal';
import type {
  GenerationState,
  MeshConflict,
  MeshSession,
  UnstoredWrite,
} from './session';
import {
  SESSION_JOURNAL_OPTIONS,
  sessionJournal,
  type SessionJournal,
} from './session-journal-handle';

// The boot both shells share: the journal opened (or a memory one in its place), its origin, the
// boot filter, the engine restored and the edits held while it booted.
// Nothing here touches Angular or a browser API.

/** One net change made while the boot was held; an override is its own, bumped. */
export type HeldSegment = {
  readonly ops: readonly StoreOp[];
  readonly bump: boolean;
};

/**
 * The edits made while a boot is held: the closed, non-empty segments in write order and the value
 * the open plain segment started from. Minted once the engine exists.
 */
export function bootHold<T>(
  read: () => T,
  emit: DiffOpsOptions | undefined,
): {
  start(): void;
  active(): boolean;
  /** Whether anything held is a net change. */
  written(): boolean;
  override(fn: () => void): void;
  /** Ends the hold and returns what it held. */
  take(): HeldSegment[];
  drop(): void;
} {
  // the engine's own emit options: opSync emits arrays as units unless told otherwise
  const opts: DiffOpsOptions = { ...emit, arrays: emit?.arrays ?? 'unit' };
  const net = (from: T, to: T): StoreOp[] =>
    from === to ? [] : diffOps(from, to, opts);
  let hold: { segments: HeldSegment[]; from: T } | undefined;
  let overriding = false;
  const record = (h: { segments: HeldSegment[]; from: T }, before: T): void => {
    if (hold !== h) return; // ended inside fn: nothing is held any more
    const after = read();
    const bumped = net(before, after);
    if (!bumped.length) return; // wrote nothing: the open plain segment stays open
    const segments = [
      ...h.segments,
      { ops: net(h.from, before), bump: false },
      { ops: bumped, bump: true },
    ].filter((s) => s.ops.length > 0);
    hold = { segments, from: after };
  };
  return {
    start: () => {
      hold = { segments: [], from: read() };
    },
    active: () => hold !== undefined,
    written: () =>
      !!hold && (hold.segments.length > 0 || net(hold.from, read()).length > 0),
    override: (fn) => {
      const h = hold;
      if (!h || overriding) {
        fn();
        return;
      }
      const before = read();
      overriding = true;
      let failed = false;
      let error: unknown;
      try {
        fn();
      } catch (e) {
        failed = true;
        error = e;
      } finally {
        overriding = false;
      }
      // the writes fn made keep the override's authority, also when fn threw
      record(h, before);
      if (failed) throw error;
    },
    take: () => {
      const h = hold;
      hold = undefined;
      if (!h) return [];
      return [...h.segments, { ops: net(h.from, read()), bump: false }].filter(
        (s) => s.ops.length > 0,
      );
    },
    drop: () => {
      hold = undefined;
    },
  };
}

/** A session journal, opened, with its origin stored. */
export type OpenedJournal = {
  /** The handle the session is given. */
  readonly journal: SessionJournal;
  readonly origin: string;
  /** The stored journal could not be read: this boot runs over a memory journal of its own. */
  readonly unreadable: string | null;
  /** Whether the journal is held in memory: no store was given, or the stored one could not be read. */
  readonly memory: boolean;
};

const mintOrigin = (): string => {
  const c = globalThis.crypto;
  if (c?.randomUUID) return c.randomUUID();
  if (c?.getRandomValues)
    return Array.from(c.getRandomValues(new Uint8Array(16)), (b) =>
      b.toString(16).padStart(2, '0'),
    ).join('');
  return Date.now().toString(36) + Math.random().toString(36).substring(2);
};

/** What a boot's load read. */
export type BootRead = {
  /** What storage holds; null when the stored journal could not be read. */
  readonly stored: JournalState | null;
  /** The stored journal could not be read, and why; this boot then runs over a memory journal. */
  readonly unreadable: string | null;
  /** Whether the journal is held in memory: no store was given, or the stored one could not be read. */
  readonly memory: boolean;
};

/** A boot's journal, opened: the handle exists from here, and its first record is beside it. */
export type BootOpen = OpenedJournal & {
  /**
   * Resolves once the journal holds its origin: at once when it had one, else when the record that
   * stores it is stored. Rejects with `'moved'` when that record is refused, `'exhausted'`, `'storage'`
   * when its outcome is not known, and `'closed'` when the boot ends first.
   */
  readonly born: Promise<void>;
};

/**
 * One boot of a session journal, from the removal of the old slot to the first record. It can be
 * ended at any moment, and no step is started after it has ended.
 */
export type SessionBoot = {
  /**
   * Resolves with what the load read. A boot ended while the load's reads are out lets them answer,
   * closes the journal unwritten, and resolves from them all the same. Rejects with `'closed'` when
   * the boot ended before any read was issued, and with `'unreadable'` when it ended while a stored
   * journal that cannot be read was being read.
   */
  readonly loaded: Promise<BootRead>;
  /**
   * Opens the loaded journal: the handle at once, and the record that stores a new origin when the
   * journal has none. Call it once, after `loaded` resolved and before `end()`.
   */
  open(): BootOpen;
  /** Ends the boot: no step is started after it, and an opened journal is closed. */
  end(): void;
  /** Whether a load's reads are out. */
  reading(): boolean;
  /** The position the boot's journal knew last: readable once the load has answered, and after `end()`. */
  tip(): JournalTip | null;
  /** The name the boot's journal writes its batches under; null before a load is issued. */
  instance(): string | null;
};

/** What a boot tells while it runs. */
export type SessionBootHooks = {
  /** The stored journal cannot be read, and the boot goes on over a memory journal. */
  readonly onUnreadable?: (reason: string) => void;
};

const bornReason = (e: unknown): string => {
  const why = e instanceof Error ? e.message : String(e);
  return why === 'moved' || why === 'exhausted' || why === 'closed'
    ? why
    : 'storage';
};

/**
 * Boots the journal under `key` in `store` (a memory journal without one): removes the old client's
 * slot under `key` unread, when the store can delete, then reads the journal. Nothing is written
 * until `open()`. A stored journal that cannot be read is left untouched and this boot runs over a
 * memory journal. An origin minted by `open()` starts with `originPrefix`; a journal that holds an
 * origin keeps it.
 */
export function sessionBoot(
  outbox: { readonly store: JournalStore; readonly key: string } | undefined,
  hooks: SessionBootHooks = {},
  originPrefix = '',
): SessionBoot {
  let ended = false;
  let reading = false;
  let j: Journal<JournalRecord, JournalState> | null = null;
  let handle: SessionJournal | null = null;
  let unreadable: string | null = null;
  const memory = () =>
    createJournal(memoryJournalPort(), SESSION_JOURNAL_OPTIONS);

  const read = async (
    journal: Journal<JournalRecord, JournalState>,
  ): Promise<boolean> => {
    j = journal;
    reading = true;
    try {
      await journal.load();
      return true;
    } catch {
      unreadable ??= journal.failed() ?? 'unreadable';
      return false;
    } finally {
      reading = false;
      if (ended) journal.close();
    }
  };

  const run = async (): Promise<BootRead> => {
    if (outbox) {
      const del = outbox.store.del;
      if (del) {
        try {
          await del.call(outbox.store, outbox.key);
        } catch {
          // the old slot is never read: a failure to remove it changes nothing
        }
      }
      if (ended) throw new Error('closed');
      const stored = createJournal(
        storeJournalPort(outbox.store, outbox.key),
        SESSION_JOURNAL_OPTIONS,
      );
      if (await read(stored))
        return { stored: stored.durable(), unreadable: null, memory: false };
      if (ended) throw new Error('unreadable');
      stored.close();
      hooks.onUnreadable?.(unreadable as string);
      if (ended) throw new Error('closed');
    }
    const mem = memory();
    if (!(await read(mem))) throw new Error('unreadable');
    return {
      stored: outbox ? null : mem.durable(),
      unreadable,
      memory: true,
    };
  };

  const loaded = run();
  return {
    loaded,
    open: () => {
      if (ended || !j || reading) throw new Error('closed');
      if (handle) throw new Error('opened');
      const journal = sessionJournal(j);
      handle = journal;
      const opened = {
        journal,
        unreadable,
        memory: !outbox || unreadable !== null,
      };
      const had = journal.state().origin;
      if (had) return { ...opened, origin: had, born: Promise.resolve() };
      const origin = originPrefix + mintOrigin();
      const landed = journal.submit([{ k: 'born', origin }]);
      const stop = journal.ended();
      const born = landed
        ? landed.catch((e: unknown) => {
            throw new Error(bornReason(e));
          })
        : Promise.reject(
            new Error(
              stop && stop.kind !== 'cleared' && stop.kind !== 'storage'
                ? stop.kind
                : 'storage',
            ),
          );
      return { ...opened, origin, born };
    },
    end: () => {
      if (ended) return;
      ended = true;
      if (handle) handle.close();
      else if (!reading) j?.close();
    },
    reading: () => reading,
    tip: () => j?.tip() ?? null,
    instance: () => j?.instance() ?? null,
  };
}

/**
 * Opens the journal under `key` in `store` (a memory journal without one), removes the old client's
 * slot under `key` unread, and stores a new origin when the journal has none. A stored journal that
 * cannot be read is left untouched and this boot runs over a memory journal. Rejects when the
 * origin cannot be stored.
 */
export async function openSessionJournal(
  outbox: { readonly store: JournalStore; readonly key: string } | undefined,
): Promise<OpenedJournal> {
  const boot = sessionBoot(outbox);
  await boot.loaded;
  const { born, ...opened } = boot.open();
  await born;
  return opened;
}

/**
 * `policy` for a boot, which has no caller to throw to: a rule that throws has given no answer, so
 * the error is reported and the write goes to the relay, which judges it.
 */
export function bootPolicy(
  policy: OpPolicy | undefined,
  isBooting: () => boolean,
  report: (error: unknown) => void,
): OpPolicy | undefined {
  if (!policy) return undefined;
  const answer = (ask: () => boolean): boolean => {
    if (!isBooting()) return ask();
    try {
      return ask();
    } catch (error) {
      report(error);
      return true;
    }
  };
  return {
    canWrite: (...a) => answer(() => policy.canWrite?.(...a) ?? true),
    validate: (...a) => answer(() => policy.validate?.(...a) ?? true),
  };
}

/** Whether a journal's state holds nothing pending and no held conflict. */
export const holdsNothingOutstanding = (s: JournalState): boolean =>
  pendingEnvelopes(s).length === 0 && heldConflicts(s).length === 0;

/**
 * Judges every restored pending write `sendable` refuses as incompatible, in one group, and returns
 * how many it judged.
 */
export function judgeIncompatible(
  journal: SessionJournal,
  sendable: (env: OpEnvelope) => boolean,
): number {
  const s = journal.state();
  const origin = s.origin;
  if (!origin) return 0;
  const bad = pendingEnvelopes(s).filter((env) => !sendable(env));
  if (!bad.length) return 0;
  // a journal closed before the verdict is stored rejects it
  journal
    .submit(
      bad.map((env): JournalRecord => ({
        k: 'judged',
        origin,
        version: env.version,
        verdict: 'incompatible',
      })),
    )
    ?.catch(() => undefined);
  return bad.length;
}

/**
 * Continues the engine from the journal and returns the frontier captured before it, which observes
 * nothing of the restored writes.
 */
export function restoreEngine<T>(
  sync: OpSync<T>,
  journal: SessionJournal,
): DotFrontier {
  const observed = sync.captureFrontier();
  const r = restoreInput(journal.state());
  sync.restore(r.envs, r.highWater, undefined, r.clock);
  return observed;
}

/**
 * One write per held segment, in order, citing nothing the frontier did not observe. Given
 * `together` (a session's `recordTogether`), the writes are recorded as one group.
 */
export function mintHeld<T>(
  sync: OpSync<T>,
  observed: DotFrontier,
  held: readonly HeldSegment[],
  together: (fn: () => void) => void = (fn) => fn(),
): void {
  if (!held.length) return;
  together(() =>
    sync.commitScope(observed, () => {
      for (const s of held) sync.emitOps(s.ops, { bump: s.bump });
    }),
  );
}

/** What a session shows its shell, read at each of its changes. */
export type SessionView = {
  readonly acked: boolean;
  readonly conflicts: readonly MeshConflict[];
  readonly unstored: readonly UnstoredWrite[];
  readonly generation: GenerationState | undefined;
};

const conflictsKey = (list: readonly MeshConflict[]): string =>
  list.map((c) => `${c.env.version}:${c.cause}`).join(',');
const unstoredKey = (list: readonly UnstoredWrite[]): string =>
  list.map((u) => `${u.env.version}:${u.reason}`).join(',');
const sameGeneration = (
  a: GenerationState | undefined,
  b: GenerationState | undefined,
): boolean =>
  a === b ||
  (!!a &&
    !!b &&
    a.instance === b.instance &&
    a.index === b.index &&
    a.reason === b.reason &&
    a.policy === b.policy);

/** What the session shows now, keeping the previous lists and generation when they are unchanged. */
export const sessionView = (
  session: MeshSession,
  prev: SessionView | undefined,
): SessionView => {
  const conflicts = session.conflicts();
  const unstored = session.unstored();
  const generation = session.generation();
  return {
    acked: session.acked(),
    conflicts:
      prev && conflictsKey(prev.conflicts) === conflictsKey(conflicts)
        ? prev.conflicts
        : conflicts,
    unstored:
      prev && unstoredKey(prev.unstored) === unstoredKey(unstored)
        ? prev.unstored
        : unstored,
    generation:
      prev && sameGeneration(prev.generation, generation)
        ? prev.generation
        : generation,
  };
};
