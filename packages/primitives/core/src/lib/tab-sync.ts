import { writeOutsideTransactions } from './concurrent/active-transaction';
import { supersedeOwner } from './concurrent/transaction';
import { isServer } from './platform';
import {
  DestroyRef,
  effect,
  inject,
  Injector,
  isDevMode,
  untracked,
  type WritableSignal,
  InjectionToken,
} from '@angular/core';
import { STORE_KIND, type StoreKind } from './store/internals';
import type { DiffOpsOptions } from './store/op-log';
import {
  createConvergingApply,
  OP_PROTO_VERSION,
  opSync,
  type MergePolicyEntry,
  type OpEnvelope,
  type OpSyncCheckpoint,
  type OpSyncOptions,
} from './store/op-sync';
import type { TransactionHold } from './store/transaction-hold';

// Join messages carry the op-protocol version alongside the envelopes' own: hydration ingests
// register STATE, so an unversioned join lane would let mismatched peers pair silently and then
// half-sync (hydrate once, drop live traffic forever after). Mismatched join messages are
// ignored instead — the joiner's hello timeout takes over and each version cohort runs
// independently, loud on the envelope lane. A pre-versioning peer's messages simply lack the
// field and fail the same check.
type TabMsg =
  | { t: 'env'; env: OpEnvelope }
  | { t: 'hello'; proto: number; from: string; wm: Record<string, number> }
  // a checkpoint (root + register state + watermark), NOT a bare value: the joiner must
  // inherit supersession state or already-superseded stragglers would resurrect on it
  | { t: 'state'; proto: number; to: string; state: OpSyncCheckpoint<object> }
  | { t: 'uptodate'; proto: number; to: string };

type Claim = Record<string, number>;

/** The higher of two claims, origin by origin. */
const highest = (a: Claim, b: Claim): Claim => {
  const out = { ...a };
  for (const [o, v] of Object.entries(b)) out[o] = Math.max(out[o] ?? 0, v);
  return out;
};

/** Writes of an origin are missing after `held`; from `from` on they are held again, up to `last`. */
type Hole = {
  readonly held: number;
  readonly from: number;
  readonly last: OpEnvelope;
};

/**
 * A replica that others catch up with directly, with no relay that keeps the history. What it says it
 * holds is true, as a claim stops at the first missing version, and a state it is given is joined
 * with its own, so neither side loses a write the other lacks. `webrtc-mesh.ts` in the mesh client
 * has the same function: a change goes into both.
 */
function peerReplica<T extends object>(
  source: WritableSignal<T>,
  opt: Omit<OpSyncOptions, 'onGap'>,
) {
  const holes = new Map<string, Hole>();
  const met = new Set<string>();
  let missingAfter: number | undefined;
  const sync = opSync(source, {
    ...opt,
    onGap: (_origin, expected) => (missingAfter = expected - 1),
  });

  const heldOf = (origin: string): number | undefined =>
    sync.watermark()[origin];

  const withHoles = (wm: Claim): Claim => {
    for (const [o, { held }] of holes) wm[o] = held;
    return wm;
  };

  return {
    sync,
    /** Per origin, the version up to which this replica holds every write. */
    claim: (): Claim => withHoles(sync.watermark()),
    hasHoles: (): boolean => holes.size > 0,
    /** Whether this replica holds a write that a peer with this claim may lack. */
    holdsBeyond: (claim: Claim): boolean =>
      Object.entries(sync.watermark()).some(([o, v]) => v > (claim[o] ?? 0)),
    isBehind: (claim: Claim): boolean => {
      const mine = withHoles(sync.watermark());
      return Object.entries(claim).some(([o, v]) => v > (mine[o] ?? 0));
    },
    /** Takes an envelope in; `true` when it shows that writes before it are missing. */
    receive: (env: OpEnvelope): boolean => {
      const from = env.origin;
      const isFirst =
        from !== sync.origin && !met.has(from) && heldOf(from) === undefined;
      // on a bus that delivers at once, another envelope can be taken inside this call
      const outer = missingAfter;
      missingAfter = undefined;
      let held: number | undefined;
      try {
        sync.receive(env);
        held = missingAfter;
      } finally {
        missingAfter = outer;
      }
      if (from === sync.origin) return false;
      if (isFirst) {
        if (heldOf(from) !== env.version) return false; // refused
        if (env.version > 1) held = 0;
      }
      met.add(from);
      const hole = holes.get(from);
      if (held !== undefined)
        holes.set(from, {
          held: hole?.held ?? held,
          from: env.version,
          last: env,
        });
      else if (hole && heldOf(from) === env.version)
        holes.set(from, { ...hole, last: env });
      return held !== undefined;
    },
    /**
     * All this replica holds. The claim of the state stops at a hole, so the last write above each
     * goes after it: that tells the peer it holds more than the claim says.
     */
    answer: (): {
      readonly state: OpSyncCheckpoint<T>;
      readonly above: readonly OpEnvelope[];
    } => {
      const state = sync.snapshot();
      return {
        state: { ...state, wm: withHoles({ ...state.wm }) },
        above: [...holes.values()].map(({ last }) => last),
      };
    },
    /**
     * Joins a peer's state with what this replica holds. A value nobody wrote is in no register: it is
     * taken from the peer when the peer holds all this replica does, or when `takesBase` is set.
     */
    join: (state: OpSyncCheckpoint<object>, takesBase = false): void => {
      const mine = sync.snapshot();
      const holdsAll = Object.entries(mine.wm).every(
        ([o, v]) => (state.wm[o] ?? 0) >= v,
      );
      let { registers } = state;
      if (mine.registers.length) {
        const both = createConvergingApply();
        both.load(mine.registers);
        both.load(registers);
        registers = both.checkpoint();
      }
      sync.hydrate({
        ...state,
        root: holdsAll || takesBase ? (state.root as T) : mine.root,
        registers,
        wm: highest(mine.wm, state.wm),
      });
      for (const [o, hole] of [...holes]) {
        const held = Math.max(hole.held, state.wm[o] ?? 0);
        if (held >= hole.from - 1) holes.delete(o);
        else holes.set(o, { ...hole, held });
      }
    },
  };
}

const RETRY_MIN_MS = 250;
const RETRY_MAX_MS = 30_000;

/**
 * Op-mode sync for a writable store: hello exchange, then live envelopes. A tab asks again whenever
 * it learns that it lacks a write, and takes an answer at any time, also a late or a second one.
 */
function storeTabSync(
  sig: WritableSignal<object>,
  opt: StoreTabSyncOptions & { id: string },
  bus: TabSyncBus,
  injector: Injector,
): void {
  const replica = peerReplica(sig, {
    writer: opt.writer ?? 'local',
    policies: opt.policies,
    injector,
    emit: opt.emit,
    hold: opt.hold,
  });
  const { sync } = replica;
  const helloTimeoutMs = opt.helloTimeoutMs ?? 250;
  const jitterMs = opt.jitterMs ?? 25;

  let phase: 'joining' | 'live' = 'joining';
  // until a tab answered this one, or this one another, values nobody wrote come from the answer
  let isBased = false;
  const joinBuffer: OpEnvelope[] = [];
  const waiting = new Map<string, Claim>();
  const answers = new Map<
    string,
    { readonly claim: Claim; readonly timer: ReturnType<typeof setTimeout> }
  >();
  // the highest claims of states sent to other tabs
  let heard: Claim = {};
  let askTimer: ReturnType<typeof setTimeout> | undefined;
  let asksAgain = false;

  // what a post that raised left to do
  let unsent: OpEnvelope | undefined;
  let owesHello = false;
  const owedAnswers = new Map<string, Claim>();
  let couldNotTake = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryMs = RETRY_MIN_MS;
  let isReported = false;

  function armRetry(): void {
    if (retryTimer !== undefined) return;
    retryTimer = setTimeout(retry, retryMs);
    retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
  }

  function retry(): void {
    retryTimer = undefined;
    if (owesHello) {
      owesHello = false;
      if (askTimer === undefined) ask();
      else hello();
    }
    if (unsent) sendOwn(unsent);
    for (const [to, claim] of [...owedAnswers]) {
      owedAnswers.delete(to);
      respond(to, claim);
    }
    if (owesHello || unsent || owedAnswers.size) return;
    isReported = false;
    if (!couldNotTake) retryMs = RETRY_MIN_MS;
  }

  function report(what: string, error: unknown): void {
    if (isReported) return;
    isReported = true;
    console.error(
      `[@mmstack/primitives] tabSync "${opt.id}": ${what}. It is tried again until it works; until then the tabs can show different values.`,
      error,
    );
  }

  function isSent(send: () => void): boolean {
    try {
      send();
      return true;
    } catch (error) {
      report('a message to the other tabs could not be sent', error);
      armRetry();
      return false;
    }
  }

  function takeFailed(error: unknown): void {
    report('what another tab sent could not be taken in', error);
    couldNotTake = true;
    owesHello = true;
    armRetry();
  }

  function sendOwn(env: OpEnvelope): void {
    // the last one is enough to keep: it shows the others that those before it are missing
    unsent = isSent(() => post({ t: 'env', env })) ? undefined : env;
  }

  function hello(): void {
    owesHello = !isSent(() =>
      post({
        t: 'hello',
        proto: OP_PROTO_VERSION,
        from: sync.origin,
        wm: replica.claim(),
      }),
    );
  }

  function ask(): void {
    if (askTimer !== undefined) {
      asksAgain = true;
      return;
    }
    askTimer = setTimeout(() => {
      askTimer = undefined;
      goLive();
      answerWaiting({});
      askIfNeeded();
    }, helloTimeoutMs);
    hello();
  }

  /** Once an ask has ended: what came up meanwhile can be missing from the answer. */
  function askIfNeeded(): void {
    const isNeeded = asksAgain || replica.isBehind(heard);
    asksAgain = false;
    heard = {};
    if (isNeeded) ask();
  }

  function take(envs: readonly OpEnvelope[]): void {
    let isMissing = false;
    for (const env of envs) {
      try {
        if (replica.receive(env)) isMissing = true;
      } catch (error) {
        takeFailed(error);
      }
    }
    if (isMissing) ask();
  }

  function goLive(): void {
    if (phase === 'live') return;
    phase = 'live';
    take(joinBuffer.splice(0));
  }

  function respond(to: string, claim: Claim): void {
    isBased = true;
    const isAnswered = isSent(() => {
      if (!replica.holdsBeyond(claim)) {
        post({ t: 'uptodate', proto: OP_PROTO_VERSION, to });
        return;
      }
      const { state, above } = replica.answer();
      post({ t: 'state', proto: OP_PROTO_VERSION, to, state });
      for (const env of above) post({ t: 'env', env });
    });
    if (!isAnswered) owedAnswers.set(to, claim);
  }

  function scheduleAnswer(to: string, claim: Claim): void {
    const scheduled = answers.get(to);
    if (scheduled) {
      answers.set(to, { ...scheduled, claim });
      return;
    }
    // `jitterMs: 0` answers HERE, in the message handler, with no timer at all. This is the
    // difference between "as fast as possible" and "possible": a hidden tab's timers are
    // aligned to ≥1s, so even setTimeout(0) from a backgrounded responder routinely outlives
    // the joiner's hello window — while message events are not throttled. A channel whose
    // typical population is one hidden responder (a builder answering its preview tab) opts
    // in; the jittered path stays the default for many-peer channels.
    if (jitterMs === 0) {
      respond(to, claim);
      return;
    }
    // first responder wins: jittered answer, cancelled when someone else says as much first
    const timer = setTimeout(() => {
      const asked = answers.get(to)?.claim ?? claim; // it can have asked again, or been told some
      answers.delete(to);
      respond(to, asked);
    }, Math.random() * jitterMs);
    answers.set(to, { claim, timer });
  }

  /** Tabs that asked while this one was joining, but for those told as much by whoever answered. */
  function answerWaiting(told: Claim): void {
    const asked = [...waiting];
    waiting.clear();
    for (const [to, claim] of asked) {
      const known = highest(claim, told);
      if (replica.holdsBeyond(known)) scheduleAnswer(to, known);
    }
  }

  /** Another tab answered `to`: this one still does when it holds more than that. */
  function heardAnswer(to: string, told: Claim): void {
    // what came in while joining is not held yet, so whether to answer is judged once live
    const asked = waiting.get(to);
    if (asked) waiting.set(to, highest(asked, told));

    const scheduled = answers.get(to);
    if (scheduled) {
      const claim = highest(scheduled.claim, told);
      if (replica.holdsBeyond(claim)) answers.set(to, { ...scheduled, claim });
      else {
        clearTimeout(scheduled.timer);
        answers.delete(to);
      }
    }

    const owed = owedAnswers.get(to);
    if (owed) {
      const claim = highest(owed, told);
      if (replica.holdsBeyond(claim)) owedAnswers.set(to, claim);
      else owedAnswers.delete(to);
    }

    // while an answer to this tab is awaited, it is judged after that answer
    heard = highest(heard, told);
    if (askTimer === undefined) askIfNeeded();
  }

  function answered(state?: OpSyncCheckpoint<object>): void {
    if (state) {
      try {
        replica.join(state, !isBased);
        couldNotTake = false;
        retryMs = RETRY_MIN_MS;
        isBased = true;
      } catch (error) {
        takeFailed(error);
      }
    }
    clearTimeout(askTimer);
    askTimer = undefined;
    goLive();
    answerWaiting(state?.wm ?? {});
    askIfNeeded();
  }

  const { unsub, post } = bus.subscribe<TabMsg>(opt.id, (msg) => {
    if (!msg || typeof msg !== 'object') return;
    // the envelope lane has its own loud guard in `receive`; join messages are fenced here
    if (msg.t !== 'env' && msg.proto !== OP_PROTO_VERSION) return;
    switch (msg.t) {
      case 'env':
        if (phase === 'joining') joinBuffer.push(msg.env);
        else take([msg.env]);
        return;
      case 'hello':
        if (msg.from === sync.origin) return;
        if (phase === 'live') scheduleAnswer(msg.from, msg.wm);
        else waiting.set(msg.from, msg.wm);
        return;
      case 'state':
        if (msg.to === sync.origin) answered(msg.state);
        else heardAnswer(msg.to, msg.state.wm);
        return;
      case 'uptodate':
        if (msg.to === sync.origin) answered();
        else heardAnswer(msg.to, {});
        return;
    }
  });

  const unsubEnv = sync.subscribe(sendOwn);
  ask();

  injector.get(DestroyRef).onDestroy(() => {
    clearTimeout(askTimer);
    for (const { timer } of answers.values()) clearTimeout(timer);
    answers.clear();
    // destroy drains the outbox: keep the envelope subscriber until it has posted
    sync.destroy();
    unsubEnv();
    if (unsent) sendOwn(unsent);
    clearTimeout(retryTimer);
    unsub();
  });
}

/**
 * The cross-tab transport `tabSync` rides. The default is {@link MessageBus} (a `BroadcastChannel`);
 * pass a custom one through `tabSync`'s `bus` option to route over a different channel, or to drive
 * tabs deterministically in a test. `subscribe` returns an unsubscribe handle plus a `post` that
 * fans the value to every OTHER tab on the same `id`.
 */
export type TabSyncBus = {
  subscribe<T>(
    id: string,
    listener: (data: T) => void,
  ): { unsub: () => void; post: (value: T) => void };
};

export class MessageBus implements TabSyncBus {
  private readonly channel = new BroadcastChannel('mmstack-tab-sync-bus');
  private readonly listeners = new Map<
    string,
    Set<(ev: MessageEvent) => void>
  >();

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      this.channel.close();
      this.listeners.clear();
    });
  }

  subscribe<T>(id: string, listener: (data: T) => void) {
    const wrapped = (ev: MessageEvent) => {
      try {
        if (ev.data?.id === id) listener(ev.data?.value);
      } catch {
        // noop
      }
    };
    this.channel.addEventListener('message', wrapped);
    let set = this.listeners.get(id);
    if (!set) {
      set = new Set();
      this.listeners.set(id, set);
    }
    set.add(wrapped);

    return {
      unsub: () => {
        this.channel.removeEventListener('message', wrapped);
        const cur = this.listeners.get(id);
        if (!cur) return;
        cur.delete(wrapped);
        if (cur.size === 0) this.listeners.delete(id);
      },
      post: (value: T) => this.channel.postMessage({ id, value }),
    };
  }
}

/** The bus `tabSync` falls back to: one `BroadcastChannel` per environment injector. */
export const MESSAGE_BUS = new InjectionToken<TabSyncBus>(
  '@mmstack/primitives:message-bus',
  { providedIn: 'root', factory: () => new MessageBus() },
);

/**
 * @deprecated The generated id hashes the call-site stack line, which collides when a shared
 * helper calls {@link tabSync} for multiple signals and diverges across minified builds during
 * a rolling deploy. Pass an explicit `{ id }` instead.
 */
export function generateDeterministicID(): string {
  const stack = new Error().stack;
  if (stack) {
    // Look for the actual caller (first non-internal frame)
    const lines = stack.split('\n');
    for (let i = 2; i < lines.length; i++) {
      const line = lines[i];
      if (line && !line.includes('tabSync') && !line.includes('MessageBus')) {
        let hash = 0;
        for (let j = 0; j < line.length; j++) {
          const char = line.charCodeAt(j);
          hash = (hash << 5) - hash + char;
          hash = hash & hash;
        }
        return `auto-${Math.abs(hash)}`;
      }
    }
  }
  throw new Error(
    'Could not generate deterministic ID, please provide one manually.',
  );
}

/*
 * @deprecated Use `SyncSignalOptions` instead and pass it as the second argument to `tabSync`.
 */
type LegacySyncSignalOptions = {
  id?: string;
};

/*
 * Options for configuring the behavior of the `tabSync` function.
 */
export type SyncSignalOptions = {
  /* The channel id used to synchronize across tabs */
  id: string;
  /**
   * Injector used when `tabSync` is called outside an injection context.
   *
   * NOTE: `tabSync` is intentionally NOT pausable. Pausing the outbound broadcast would let its
   * mount-time echo guard swallow a value changed while hidden, so other tabs would silently miss
   * it — a cross-tab consistency gap not worth the negligible saving. The channel stays live.
   */
  injector?: Injector;
  /** Cross-tab transport. Defaults to the injected {@link MESSAGE_BUS} (a `BroadcastChannel`). */
  bus?: TabSyncBus;
};

/**
 * Store mode (`tabSync(store, …)`): syncs structural OPS instead of whole values — concurrent
 * edits to different leaves merge instead of clobbering, and a joining tab hydrates from a
 * peer via the hello exchange.
 *
 * A tab that finds it lacks a write asks the others again, and an answer is joined with what the tab
 * holds, at any time. A send or a receive that throws is reported once with `console.error` and tried
 * again with a growing pause; it does not throw into the code that wrote. A value nobody wrote is not
 * exchanged between two tabs that both wrote: start every tab from the same initial value.
 */
export type StoreTabSyncOptions = SyncSignalOptions & {
  /** Principal pseudonym on emitted envelopes. Tabs share one user, so a default is fine. */
  writer?: string;
  /** Per-path merge policies (`lww` default; `mergeThree`, `preserve`, or custom). */
  policies?: readonly MergePolicyEntry[];
  /** How long a joining tab waits for a peer's answer before it goes on alone. A later one is still joined. */
  helloTimeoutMs?: number;
  /** Max response jitter. After the first answer, only a tab that holds more than it says answers too. */
  jitterMs?: number;
  /** How local writes are diffed into ops (forwarded to `opSync`; see `DiffOpsOptions`). Absent: as before. */
  emit?: DiffOpsOptions;
  /**
   * With `transactionHold()`, what a transaction writes on the store is kept back until the
   * transaction ends, and nobody else sees a write that is aborted (forwarded to `opSync`). Absent: it is
   * sent as it is made, with a warning in dev mode; `false`: the same with no warning. Every sync of a
   * store wants the same.
   */
  hold?: TransactionHold | false;
};

/**
 * @example tabSync(signal('dark'), { id: 'theme' })
 */
export function tabSync<T extends WritableSignal<any>>(
  sig: T,
  opt: StoreTabSyncOptions | SyncSignalOptions | string,
): T;

/**
 * @deprecated Use `tabSync` with `SyncSignalOptions` instead and pass the options as the second argument
 * @throws {Error} When deterministic ID generation fails and no explicit ID is provided
 */
export function tabSync<T extends WritableSignal<any>>(
  sig: T,
  opt?: LegacySyncSignalOptions,
): T;

/**
 * Synchronizes a WritableSignal across browser tabs using BroadcastChannel API.
 *
 * Creates a shared signal that automatically syncs its value between all tabs
 * of the same application. When the signal is updated in one tab, all other
 * tabs will receive the new value automatically.
 *
 * @template T - The type of the WritableSignal
 * @param sig - The WritableSignal to synchronize across tabs
 * @param opt - configuration object
 * @param opt.id - Explicit channel ID for synchronization.
 *
 * @returns The same WritableSignal instance, now synchronized across tabs
 *
 *
 * @example
 * ```typescript
 * // With explicit ID (recommended)
 * const theme = tabSync(signal('dark'), { id: 'theme' });
 * const userPrefs = tabSync(signal({ lang: 'en' }), { id: 'user-preferences' });
 *
 * // Changes in one tab will sync to all other tabs
 * theme.set('light'); // All tabs will update to 'light'
 * ```
 *
 * @remarks
 * - Only works in browser environments (returns original signal on server)
 * - Uses a single BroadcastChannel for all synchronized signals
 * - Automatically cleans up listeners when the injection context is destroyed
 * - Initial signal value after sync setup is not broadcasted to prevent loops
 * - Received values are not re-broadcast. One redundant hop is possible when two equal values
 *   arrive before the sync effect runs; peers ignore it, so tabs still converge
 *
 */
export function tabSync<T extends WritableSignal<any>>(
  sig: T,
  opt?: SyncSignalOptions | LegacySyncSignalOptions | string,
): T {
  const optObj =
    typeof opt === 'object' ? (opt as SyncSignalOptions) : undefined;
  const injector = optObj?.injector ?? inject(Injector);

  if (isServer(injector)) return sig;

  const id =
    typeof opt === 'string' ? opt : (opt?.id ?? generateDeterministicID());

  const bus = optObj?.bus ?? injector.get(MESSAGE_BUS);

  const storeKind = (sig as { [STORE_KIND]?: StoreKind })[STORE_KIND];
  if (storeKind === 'writable') {
    storeTabSync(
      sig as WritableSignal<object>,
      { ...(optObj as StoreTabSyncOptions), id },
      bus,
      injector,
    );
    return sig;
  }
  if (storeKind === 'readonly') {
    if (isDevMode()) {
      console.warn(
        '[@mmstack/primitives] tabSync: a readonly store cannot receive remote ops — not synced.',
      );
    }
    return sig;
  }
  if (storeKind === 'mutable' && isDevMode()) {
    console.warn(
      '[@mmstack/primitives] tabSync: mutable stores fall back to whole-value sync (op diffing needs copy-on-write).',
    );
  }

  const NONE = Symbol();
  let received: unknown = NONE;
  let last: unknown = untracked(sig);
  const { unsub, post } = bus.subscribe(id, (next) => {
    const before = untracked(sig);
    received = next;
    // no write of a transaction that is open: its abort would take away what another tab wrote
    writeOutsideTransactions(supersedeOwner, () => sig.set(next));
    if (untracked(sig) === before) received = NONE;
  });

  const effectRef = effect(
    () => {
      const val = sig();
      if (val === last) return; // unchanged since last seen → nothing to post
      last = val;
      // came from bus → don't echo
      if (val === received) {
        received = NONE;
        return;
      }
      received = NONE;
      post(val);
    },
    { injector },
  );

  injector.get(DestroyRef).onDestroy(() => {
    effectRef.destroy();
    unsub();
  });

  return sig;
}
