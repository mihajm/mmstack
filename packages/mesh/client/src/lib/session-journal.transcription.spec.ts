/**
 * The client model's fold against the real one, record by record.
 *
 * Each world of the model's faithful sweep is run with the model's own generators. Every journal of the world
 * (the durable one and each memory one) is split at its clears, as the model's spec splits it; each segment's
 * landed records are folded twice from the start: by the model's `applyRecord` (its state kept whole) and by
 * `foldJournal` (compact at every record). After every record the two are compared through one projection.
 *
 * The mapping of a model record to a real one:
 *  - a write becomes an `OpEnvelope` with the write's origin, version, instance, one `set` op at the path `[path]`
 *    with the write's epoch and its cites (a cited key `o@v` is the dot of origin `o` stamped `{ p: v, l: 0 }`), and
 *    the stamp `{ p: version, l: 0 }`, which rises with the version; its intent is that one op and the write's bump.
 *  - the model stores a seed as a `write` marked `seed` and then a `seed` record in the same group; the pair becomes
 *    one real `seed` record whose envelope is one root `set` at epoch 0, citing nothing. Nothing is compared between
 *    the two model records.
 *  - `adopted`, `acked`, `judged`, `answered` and `reported` map field for field; a key becomes its version, the
 *    evidence `[path, epoch]` becomes `{ path: [path], epoch }`.
 *
 * The projection, read on the model's `compactState` of its state and on the real state through the real readers:
 *  - the origin; the version high-water; the clock high-water (the model keeps none: through the mapping it is the
 *    version high-water); the generation held;
 *  - the pending own writes in journal order, and each one's binding (lineage, instance, index; the model keeps a
 *    replay base of -1 on a binding read from the write, so the replay base is left out);
 *  - the send queue: the model's queue in `pumpSends` with what is memory of the boot left out (the sent marks,
 *    the durability of each record, the seed the host refused, a seed of another schema version, a room known to be
 *    empty, and the durable state's pending seed); that is the pending writes bound to a generation, with a
 *    generation held, minus what the pending seed parks and what a refused seed parked;
 *  - the pending seed: its version, its schema version, what it parks (as a set), and the refused writes it
 *    carries that are still held as a conflict or listed in `unstored`;
 *  - the refused seed not yet decided: its version, what it parked that is still pending (as a set), and the
 *    refused writes it carried that are still held as a conflict or listed in `unstored`;
 *  - the held conflicts and the open entries of `unstored`, each with its verdict, in journal order;
 *  - the floor at every path of the model (`p`, `q`);
 *  - the envelopes `restore` is given: the model has no engine, so the expectation is read from its pending writes
 *    by the rule the engine's model states (with a pending seed, the seed and the writes recorded after it).
 * Left out: the model's waiters, connection, registers and every other memory of a boot; the answered and reported
 * marks themselves (they show only through the held conflicts and `unstored`); the content of a write; the verdict
 * `'incompatible'` (a restored write the boot cannot send), which the model does not have, so no world reaches it:
 * the fold's own spec covers it. A record the real fold throws on fails the comparison.
 *
 * The generators below are re-declared from `session-journal.model.spec.ts`, never imported from it.
 */
import { OP_PROTO_VERSION, type OpEnvelope } from '@mmstack/primitives/core';
import { describe, expect, it } from 'vitest';
import {
  floorAt,
  foldJournal,
  heldConflicts,
  INITIAL_JOURNAL_STATE,
  isJournalRecord,
  isJournalState,
  lostSeed,
  parkedBySeed,
  pendingEnvelopes,
  pendingSeed,
  restoreInput,
  sendQueue,
  unstoredWrites,
  type JournalRecord,
  type JournalState,
} from './session-journal';
import {
  type Act,
  type AppPlan,
  type Landed,
  type Path,
  type Rec,
  type S,
  type Storage,
  type Write,
  applyRecord,
  compactState,
  floorsOf as modelFloors,
  heldConflicts as modelHeld,
  initialState,
  lostParked as modelLostParked,
  obligations,
  parkedBy as modelParkedBy,
  PATHS,
  pendingKeys as modelPending,
  pendingSeed as modelPendingSeed,
  World,
} from './testing/session-journal-model';

// ---------------------------------------------------------------- re-declared from session-journal.model.spec.ts,
// lines 387 to 1540 (rngOf, the schedule's draws and openings, schedule, floorsRound, planOf, withDismissals,
// withPolicy), verbatim
function rngOf(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pathOf = (r: number): Path => (r < 0.6 ? 'p' : 'q');

type Draw = (rng: () => number, crashes: boolean) => Act | Act[];
const PLAIN: [number, Draw][] = [
  [
    14,
    (r) => ({
      t: 'write',
      path: pathOf(r()),
      bump: r() < 0.35,
      schemaOk: r() < 0.94,
    }),
  ],
  [14, () => ({ t: 'release' })],
  [10, () => ({ t: 'land' })],
  [10, (r) => ({ t: 'relay', pick: r() })],
  [7, (r) => ({ t: 'persist', n: 1 + Math.floor(r() * 3) })],
  [10, () => ({ t: 'out' })],
  [
    11,
    (r) =>
      r() < 0.5 ? [{ t: 'deliver' }, { t: 'release' }] : { t: 'deliver' },
  ],
  [4, (r) => ({ t: 'peer', path: pathOf(r()), bump: r() < 0.5 })],
  [
    4,
    (r) => {
      const x = r();
      const policy = x < 0.6 ? 'replay' : 'discard';
      // half the cuts collect the evidence of one path
      const y = (x * 1e4) % 1;
      return y < 0.5
        ? { t: 'cut', policy, drop: pathOf(y * 2) }
        : { t: 'cut', policy };
    },
  ],
  [2, () => ({ t: 'drop' })],
  [7, () => ({ t: 'connect' })],
  [
    3,
    (r) => {
      const pick = r();
      // a third of the answers name a conflict held on storage, offered or not
      const answer: Act = {
        t: 'answer',
        pick,
        how: r() < 0.4 ? 'discard' : 'reauthor',
        ...((pick * 1e3) % 1 < 0.33 ? { stored: true } : {}),
      };
      // half the time a waiter is made and a release runs before the answer lands
      return (pick * 1e4) % 1 < 0.5
        ? [answer, { t: 'wait' }, { t: 'release' }]
        : answer;
    },
  ],
  [2, () => ({ t: 'wait' })],
  [5, (r) => ({ t: 'compacting', on: r() < 0.5 })],
  [2, (r) => ({ t: 'press', on: r() < 0.5 })],
  [0.5, (r) => ({ t: 'lineage', empty: r() < 0.5 })],
  [1, () => ({ t: 'evict' })],
  [0.5, (r) => ({ t: 'fail', landed: r() < 0.5 })],
  [
    2.5,
    (r, crashes) =>
      crashes
        ? { t: 'crash', inflightLands: r() < 0.5, keepConn: r() < 0.3 }
        : { t: 'release' },
  ],
  [0.8, (r, crashes) => (crashes ? { t: 'relayCrash' } : { t: 'out' })],
  [3, () => ({ t: 'load' })],
  [3, (r) => ({ t: 'read', unreadable: r() < 0.08 })],
  [3.5, (r) => ({ t: 'compact', fails: r() < 0.04, prune: r() < 0.7 })],
  [0.25, () => ({ t: 'clear' })],
];
// shaped openings for rare shapes, each played into whatever state the run is in; every sweep also plays each
// opening forced into some runs
const OPENINGS: [number, Draw][] = [
  // the host refuses one frame and admits the next, and the refusal's record may be lost
  [
    0.8,
    (r, crashes) => [
      ...twoWrites('p', 'q'),
      { t: 'compacting', on: true },
      { t: 'relay', pick: r() },
      { t: 'compacting', on: false },
      { t: 'relay', pick: r() },
      { t: 'deliver' },
      ...(crashes
        ? ([
            { t: 'crash', inflightLands: false },
            { t: 'load' },
            { t: 'read' },
            { t: 'connect' },
            { t: 'relay', pick: 0.99 },
            { t: 'persist', n: 9 },
            { t: 'out' },
            { t: 'deliver' },
            { t: 'land' },
            { t: 'release' },
            { t: 'relay', pick: 0.99 },
            { t: 'deliver' },
            { t: 'release' },
          ] as Act[])
        : ([{ t: 'land' }] as Act[])),
    ],
  ],
  // a write (or a chain of two) whose predecessor is refused while it waits offline across a cut
  [
    0.6,
    (r) => [
      ...(r() < 0.5 ? chain(3) : twoWrites('p', 'p')),
      { t: 'compacting', on: true },
      { t: 'relay', pick: r() },
      { t: 'deliver' },
      { t: 'drop' },
      { t: 'compacting', on: false },
      { t: 'land' },
      { t: 'release' },
      { t: 'land' },
      ...(r() < 0.6 ? ([{ t: 'cut', policy: 'replay' }] as Act[]) : []),
      { t: 'connect' },
    ],
  ],
  // a bumped write acknowledged in a lineage at index 0, then a new lineage at index 0, then a write at that path
  [
    0.5,
    () => [
      ...newLineageInstall(),
      { t: 'write', path: 'p', bump: true, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'land' },
      ...newLineageInstall(),
      { t: 'write', path: 'p', bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
    ],
  ],
  // a crash that keeps the connection with a frame on it; the reboot's hello is taken before that frame
  [
    0.5,
    (r, crashes) =>
      crashes
        ? [
            { t: 'drop' },
            { t: 'connect' },
            { t: 'relay', pick: 0.99 },
            { t: 'persist', n: 9 },
            { t: 'out' },
            { t: 'deliver' },
            { t: 'land' },
            { t: 'release' },
            { t: 'write', path: 'p', bump: false, schemaOk: true },
            { t: 'land' },
            { t: 'release' },
            { t: 'crash', inflightLands: true, keepConn: true },
            { t: 'load' },
            { t: 'read' },
            { t: 'land' },
            { t: 'release' },
            { t: 'connect' },
            { t: 'relay', pick: 0.99 },
            { t: 'persist', n: 9 },
            { t: 'out' },
            { t: 'relay', pick: 0 },
            { t: 'deliver' },
            { t: 'land' },
            { t: 'release' },
          ]
        : [{ t: 'release' }],
  ],
  // an own write refused for a peer's bump, its conflict discarded, and a waiter made before the answer lands
  [
    0.6,
    (r) => [
      ...drain(),
      { t: 'peer', path: 'p', bump: true },
      { t: 'write', path: 'p', bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      { t: 'answer', pick: r(), how: 'discard' },
      { t: 'wait' },
      { t: 'release' },
    ],
  ],
  // a bumped write acknowledged, then a compaction while it still holds a floor
  [
    0.6,
    (r) => [
      { t: 'connect' },
      ...drain(),
      { t: 'write', path: pathOf(r()), bump: true, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'compact', fails: false, prune: r() < 0.7 },
    ],
  ],
  // a refusal makes a snapshot owed; a write is handed over behind the hello; the host refuses it at once while the
  // snapshot is on its way, and the snapshot installs on the same connection before the refusal is taken
  [
    0.6,
    () => [
      ...drain(),
      { t: 'write', path: 'q', bump: false, schemaOk: false },
      { t: 'land' },
      { t: 'release' },
      { t: 'relay', pick: 0.99 },
      { t: 'deliver' },
      { t: 'write', path: 'p', bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'land' },
      { t: 'release' },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'compacting', on: true },
      { t: 'relay', pick: 0.99 },
      { t: 'compacting', on: false },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      { t: 'relay', pick: 0.99 },
    ],
  ],
  // a version gap stalls the settled prefix; a replayed pair goes out, the first is admitted and the connection is
  // lost before its echo; the reconnect's delta names it, and the second is pre-checked against that delta
  [
    0.5,
    () => [
      { t: 'drop' },
      { t: 'connect' },
      ...drain(),
      { t: 'write', path: 'q', bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'compacting', on: true },
      { t: 'relay', pick: 0.99 },
      { t: 'compacting', on: false },
      ...drain(),
      { t: 'drop' },
      ...twoWrites('p', 'p'),
      { t: 'cut', policy: 'replay' },
      ...connectAndInstall(),
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'drop' },
      ...connectAndInstall(),
    ],
  ],
  // an own write admitted in one lineage, a new lineage, a write citing it, a cut that collects its path: the old
  // lineage's settled prefix is no evidence in the new one
  [
    0.5,
    () => [
      { t: 'drop' },
      { t: 'connect' },
      ...drain(),
      { t: 'write', path: 'p', bump: false, schemaOk: true },
      ...drain(),
      { t: 'lineage' },
      ...connectAndInstall(),
      { t: 'drop' },
      { t: 'write', path: 'p', bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'peer', path: 'p', bump: false },
      { t: 'cut', policy: 'replay', drop: 'p' },
      ...connectAndInstall(),
    ],
  ],
  // an own write admitted, the next one made offline cites it, a peer bump and a cut collect its path: only the
  // settled prefix, ending exactly at the cited version, covers it
  [
    0.5,
    () => [
      { t: 'drop' },
      { t: 'connect' },
      ...drain(),
      { t: 'write', path: 'p', bump: false, schemaOk: true },
      ...drain(),
      { t: 'drop' },
      { t: 'write', path: 'p', bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'peer', path: 'p', bump: true },
      { t: 'cut', policy: 'replay', drop: 'p' },
      ...connectAndInstall(),
    ],
  ],
  // the relay dies with an admission that was not durable yet
  [
    0.6,
    (r, crashes) => [
      { t: 'relay', pick: r() },
      crashes ? { t: 'relayCrash' } : { t: 'out' },
    ],
  ],
  // a room stored as empty: a seed carrying an offline write, a dependent minted behind it, the seed admitted
  [
    0.4,
    (r) => [
      { t: 'drop' },
      { t: 'write', path: pathOf(r()), bump: r() < 0.4, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'lineage', empty: true },
      ...connectAndInstall(),
      { t: 'write', path: pathOf(r()), bump: r() < 0.4, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      ...drain(),
    ],
  ],
  // a peer creates the room first: the seed hears seeded, its carried entry and its dependent are discarded
  [
    0.4,
    (r) => [
      { t: 'drop' },
      { t: 'write', path: 'p', bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'lineage', empty: true },
      ...connectAndInstall(),
      { t: 'write', path: 'q', bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'peer', path: pathOf(r()), bump: false },
      ...drain(),
    ],
  ],
  // a crashed boot's seed still in flight when a peer creates the room: the reboot finds it contested and sends it
  // again, and the relay's answer decides
  [
    0.4,
    (r, crashes) => [
      { t: 'lineage', empty: true },
      ...connectAndInstall(),
      ...(crashes
        ? ([
            { t: 'crash', inflightLands: true, keepConn: r() < 0.5 },
            { t: 'load' },
            { t: 'read' },
            { t: 'land' },
            { t: 'release' },
          ] as Act[])
        : ([{ t: 'drop' }] as Act[])),
      { t: 'peer', path: 'p', bump: false },
      { t: 'connect' },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'relay', pick: 0 },
      ...drain(),
    ],
  ],
  // an empty room evicted on disconnect while its seed is pending: the next join creates a new lineage and a new
  // seed supersedes the old one
  [
    0.4,
    (r) => [
      { t: 'lineage', empty: true },
      ...connectAndInstall(),
      { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'drop' },
      { t: 'evict' },
      ...connectAndInstall(),
      ...drain(),
    ],
  ],
  // the seed's admission is lost in a relay crash: the room is empty again, the seed is still pending and goes again
  [
    0.4,
    (r, crashes) => [
      { t: 'lineage', empty: true },
      ...connectAndInstall(),
      { t: 'relay', pick: 0.99 },
      crashes ? { t: 'relayCrash' } : { t: 'drop' },
      ...(r() < 0.5 ? ([{ t: 'peer', path: 'q', bump: false }] as Act[]) : []),
      ...connectAndInstall(),
      ...drain(),
    ],
  ],
  // a live seed carrying a refused write (a conflict for a peer's bump, or a schema refusal), then a crash before its
  // acknowledgement: the reboot settles it, and the conflict is subsumed
  [
    0.4,
    (r, crashes) => [
      ...drain(),
      { t: 'write', path: 'p', bump: false, schemaOk: r() < 0.6 },
      { t: 'land' },
      { t: 'release' },
      { t: 'peer', path: 'p', bump: true },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      { t: 'lineage', empty: true },
      ...connectAndInstall(),
      { t: 'relay', pick: 0.99 },
      ...(crashes
        ? ([
            { t: 'crash', inflightLands: true, keepConn: r() < 0.3 },
            { t: 'load' },
            { t: 'read' },
            { t: 'land' },
            { t: 'release' },
          ] as Act[])
        : []),
      ...connectAndInstall(),
      ...drain(),
    ],
  ],
  // the seed never reaches the relay, a peer fills the room and a cut makes a new instance: the seed is fenced
  [
    0.4,
    (r) => [
      { t: 'lineage', empty: true },
      ...connectAndInstall(),
      { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'drop' },
      { t: 'peer', path: 'p', bump: false },
      { t: 'cut', policy: r() < 0.5 ? 'replay' : 'discard' },
      ...connectAndInstall(),
      ...drain(),
    ],
  ],
  // the seed admitted and its echo lost; a cut: the newer generation's receipts name it, and the dependent goes on
  // as an ordinary write of the seed's generation
  [
    0.4,
    (r) => [
      { t: 'lineage', empty: true },
      ...connectAndInstall(),
      { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'drop' },
      { t: 'cut', policy: r() < 0.7 ? 'replay' : 'discard' },
      ...connectAndInstall(),
      ...drain(),
    ],
  ],
  // the host refuses the seed in an empty room; a write made after the loss waits for the next welcome
  [
    0.4,
    (r) => [
      { t: 'drop' },
      { t: 'write', path: 'p', bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'lineage', empty: true },
      ...connectAndInstall(),
      { t: 'compacting', on: true },
      { t: 'relay', pick: 0.99 },
      { t: 'compacting', on: false },
      { t: 'deliver' },
      { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      ...(r() < 0.5 ? ([{ t: 'peer', path: 'q', bump: false }] as Act[]) : []),
      ...drain(),
    ],
  ],
  // a conflict carried by a seed whose group is submitted and not landed: answers and a waiter in that window
  [
    0.4,
    (r) => [
      ...drain(),
      { t: 'peer', path: 'p', bump: true },
      { t: 'write', path: 'p', bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      { t: 'lineage', empty: true },
      { t: 'connect' },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'answer', pick: r(), how: 'reauthor', stored: true },
      { t: 'answer', pick: r(), how: 'discard' },
      { t: 'wait' },
      { t: 'release' },
      ...drain(),
    ],
  ],
  // a seed's echo taken and its acked not yet landed while a dependent waits; a release runs before the land
  [
    0.4,
    (r) => [
      { t: 'drop' },
      { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'lineage', empty: true },
      ...connectAndInstall(),
      { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'release' },
      ...drain(),
    ],
  ],
  // a live conflict carried by a seed the host refuses; an answer may be tried while it is hidden; the
  // next installing welcome may be the same instance, a new lineage (evicted room) or a room a peer filled
  [
    0.4,
    (r) => [
      ...drain(),
      { t: 'peer', path: 'p', bump: true },
      { t: 'write', path: 'p', bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      { t: 'lineage', empty: true },
      ...connectAndInstall(),
      { t: 'compacting', on: true },
      { t: 'relay', pick: 0.99 },
      { t: 'compacting', on: false },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      ...(r() < 0.6
        ? ([
            {
              t: 'answer',
              pick: r(),
              how: r() < 0.5 ? 'reauthor' : 'discard',
              stored: true,
            },
          ] as Act[])
        : []),
      ...(r() < 0.3
        ? ([{ t: 'drop' }, { t: 'evict' }, { t: 'connect' }] as Act[])
        : r() < 0.5
          ? ([{ t: 'peer', path: 'q', bump: false }] as Act[])
          : []),
      ...drain(),
    ],
  ],
  // a seed (carrying a live conflict half the time) hears 'seeded', a write is made before the
  // snapshot that loss asks for installs; the next installing welcome is the debt answer (not empty) or a new empty
  // lineage's, whose seed holds what the store still holds
  [
    0.4,
    (r) => [
      ...(r() < 0.5
        ? ([
            { t: 'peer', path: 'p', bump: true },
            { t: 'write', path: 'p', bump: false, schemaOk: true },
            { t: 'land' },
            { t: 'release' },
            { t: 'relay', pick: 0.99 },
            { t: 'persist', n: 9 },
            { t: 'out' },
            { t: 'out' },
            { t: 'deliver' },
            { t: 'deliver' },
            { t: 'land' },
            { t: 'release' },
          ] as Act[])
        : []),
      { t: 'drop' },
      { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'lineage', empty: true },
      ...connectAndInstall(),
      { t: 'peer', path: 'p', bump: false },
      { t: 'persist', n: 9 },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      ...(r() < 0.5
        ? ([{ t: 'lineage', empty: true }, { t: 'connect' }] as Act[])
        : []),
      ...drain(),
    ],
  ],
  // across a reboot: a seed carrying an offline write (and a live conflict half the time) with a dependent
  // hears 'seeded'; a crash; the reboot's first welcome is the room the peer filled (a snapshot that is not empty) or a
  // new empty lineage's
  [
    0.4,
    (r) => [
      ...(r() < 0.5
        ? ([
            { t: 'peer', path: 'p', bump: true },
            { t: 'write', path: 'p', bump: false, schemaOk: true },
            { t: 'land' },
            { t: 'release' },
            { t: 'relay', pick: 0.99 },
            { t: 'persist', n: 9 },
            { t: 'out' },
            { t: 'out' },
            { t: 'deliver' },
            { t: 'deliver' },
            { t: 'land' },
            { t: 'release' },
          ] as Act[])
        : []),
      { t: 'drop' },
      { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'lineage', empty: true },
      ...connectAndInstall(),
      { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'peer', path: 'p', bump: false },
      { t: 'persist', n: 9 },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      { t: 'crash', inflightLands: r() < 0.5, keepConn: r() < 0.3 },
      ...(r() < 0.5 ? ([{ t: 'lineage', empty: true }] as Act[]) : []),
      { t: 'load' },
      { t: 'read' },
      { t: 'land' },
      { t: 'release' },
      ...connectAndInstall(),
      ...drain(),
    ],
  ],
  // contested: the host refuses a seed carrying an offline write; a peer fills the room; the debt answer
  // (a snapshot of the same instance that is not empty) replaces the store; a write may follow (its content is in the
  // store); then the resend hears 'seeded', or a new empty lineage supersedes the seed first; after 'seeded' a new empty
  // lineage may come before the next snapshot
  [
    0.4,
    (r) => [
      { t: 'drop' },
      { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'lineage', empty: true },
      ...connectAndInstall(),
      { t: 'compacting', on: true },
      { t: 'relay', pick: 0.99 },
      { t: 'compacting', on: false },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      { t: 'peer', path: 'p', bump: false },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      ...(r() < 0.5
        ? ([
            { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
            { t: 'land' },
            { t: 'release' },
          ] as Act[])
        : []),
      ...(r() < 0.3
        ? ([{ t: 'lineage', empty: true }, { t: 'connect' }] as Act[])
        : ([
            { t: 'relay', pick: 0.99 },
            { t: 'persist', n: 9 },
            { t: 'out' },
            { t: 'deliver' },
            { t: 'land' },
            { t: 'release' },
            ...(r() < 0.5
              ? ([{ t: 'lineage', empty: true }, { t: 'connect' }] as Act[])
              : []),
          ] as Act[])),
      ...drain(),
    ],
  ],
  // a migration cut leaves an empty room empty with a newer schema version. Half the runs cut
  // before the hello, which the relay rejects `schema`; half cut after the hello was judged at the old version, so the
  // cut's empty welcome supersedes the seed the hello's welcome minted and the new seed (carrying a pending write,
  // sometimes with a dependent and a waiter) is dropped `schema`. Either way the session ends as outdated; sometimes
  // the ended boot is told to reconnect; then the same client boots again, or one with the newer schema, sometimes
  // after a peer filled the room. Weight 0: only forced, so no other run's schedule changes
  [
    0,
    (r) => [
      { t: 'drop' },
      { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'lineage', empty: true },
      ...(r() < 0.5
        ? ([
            { t: 'cut', policy: 'replay', migrate: true },
            ...connectAndInstall(),
          ] as Act[])
        : ([
            { t: 'connect' },
            { t: 'relay', pick: 0.99 },
            { t: 'cut', policy: 'replay', migrate: true },
            { t: 'persist', n: 9 },
            { t: 'out' },
            { t: 'out' },
            { t: 'deliver' },
            { t: 'deliver' },
            { t: 'land' },
            { t: 'release' },
            { t: 'land' },
            { t: 'release' },
          ] as Act[])),
      ...(r() < 0.6
        ? ([
            { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
            { t: 'land' },
            { t: 'release' },
          ] as Act[])
        : []),
      ...(r() < 0.5 ? ([{ t: 'wait' }] as Act[]) : []),
      { t: 'relay', pick: 0.99 },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      ...(r() < 0.5
        ? ([
            { t: 'drop' },
            { t: 'connect' },
            { t: 'relay', pick: 0.99 },
            { t: 'persist', n: 9 },
            { t: 'out' },
            { t: 'deliver' },
            { t: 'release' },
          ] as Act[])
        : []),
      ...(r() < 0.4
        ? ([
            { t: 'peer', path: 'q', bump: false },
            { t: 'persist', n: 9 },
          ] as Act[])
        : []),
      ...((upgrade: boolean, second: number): Act[] => [
        ...secondEnding(second),
        {
          t: 'crash',
          inflightLands: true,
          ...(upgrade ? { upgrade: true } : {}),
        },
      ])(r() < 0.5, r()),
      { t: 'load' },
      { t: 'read' },
      { t: 'land' },
      { t: 'release' },
      ...connectAndInstall(),
      ...drain(),
    ],
  ],
  // a seed handed over on a connection the crash keeps, then a boot of the newer schema
  // (no migration) whose hello the relay takes before or after the old copy; displacement decides whether the old
  // copy can still be admitted. Weight 0: only forced, so no other run's schedule changes
  [
    0,
    (r) => [
      { t: 'drop' },
      { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'lineage', empty: true },
      { t: 'connect' },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      ...(r() < 0.6
        ? ([
            { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
            { t: 'land' },
            { t: 'release' },
          ] as Act[])
        : []),
      {
        t: 'crash',
        inflightLands: r() < 0.5,
        upgrade: true,
        keepConn: true,
      },
      { t: 'load' },
      { t: 'read' },
      { t: 'land' },
      { t: 'release' },
      { t: 'connect' },
      ...(r() < 0.5
        ? ([
            { t: 'relay', pick: 0.99 },
            { t: 'persist', n: 9 },
            { t: 'out' },
            { t: 'deliver' },
            { t: 'land' },
            { t: 'release' },
            { t: 'relay', pick: 0 },
            { t: 'persist', n: 9 },
          ] as Act[])
        : ([
            { t: 'relay', pick: 0 },
            { t: 'persist', n: 9 },
          ] as Act[])),
      ...drain(),
    ],
  ],
  // as above, but the upgraded boot's hello is taken first and
  // its new seed is handed over and admitted (raising the room's version) before the relay takes the old seed's copy
  // from the kept connection, so a relay that keeps a displaced connection drops that copy `schema`. Weight 0: only
  // forced, so no other run's schedule changes
  [
    0,
    (r) => [
      { t: 'drop' },
      { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
      { t: 'land' },
      { t: 'release' },
      { t: 'lineage', empty: true },
      { t: 'connect' },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      ...(r() < 0.6
        ? ([
            { t: 'write', path: pathOf(r()), bump: false, schemaOk: true },
            { t: 'land' },
            { t: 'release' },
          ] as Act[])
        : []),
      {
        t: 'crash',
        inflightLands: r() < 0.5,
        upgrade: true,
        keepConn: true,
      },
      { t: 'load' },
      { t: 'read' },
      { t: 'land' },
      { t: 'release' },
      { t: 'connect' },
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'deliver' },
      { t: 'land' },
      { t: 'release' },
      { t: 'land' },
      { t: 'release' },
      { t: 'relay', pick: 0.99 },
      { t: 'relay', pick: 0 },
      { t: 'persist', n: 9 },
      { t: 'out' },
      { t: 'out' },
      ...drain(),
    ],
  ],
];
// the first ending stands: an ended session meets a second ending (a failing compaction, a clear),
// with waiters before and after it
function secondEnding(x: number): Act[] {
  if (x < 0.3)
    return [
      { t: 'compact', fails: true, prune: true },
      { t: 'wait' },
      { t: 'release' },
    ];
  if (x < 0.5)
    return [{ t: 'wait' }, { t: 'clear' }, { t: 'wait' }, { t: 'release' }];
  if (x < 0.6)
    return [
      { t: 'wait' },
      { t: 'compact', fails: true, prune: false },
      { t: 'wait' },
      { t: 'release' },
    ];
  return [];
}
// a few rounds that let pending work settle when the connection is up
function drain(): Act[] {
  return Array.from({ length: 3 }, (): Act[] => [
    { t: 'land' },
    { t: 'release' },
    { t: 'relay', pick: 0.99 },
    { t: 'persist', n: 9 },
    { t: 'out' },
    { t: 'out' },
    { t: 'deliver' },
    { t: 'deliver' },
    { t: 'land' },
    { t: 'release' },
  ]).flat();
}
function connectAndInstall(): Act[] {
  return [
    { t: 'connect' },
    { t: 'relay', pick: 0.99 },
    { t: 'persist', n: 9 },
    { t: 'out' },
    { t: 'deliver' },
    { t: 'land' },
    { t: 'release' },
  ];
}
function newLineageInstall(): Act[] {
  return [
    { t: 'lineage' },
    { t: 'connect' },
    { t: 'relay', pick: 0.99 },
    { t: 'persist', n: 9 },
    { t: 'out' },
    { t: 'deliver' },
    { t: 'land' },
    { t: 'release' },
  ];
}
function chain(n: number): Act[] {
  return Array.from({ length: n }, (): Act[] => [
    { t: 'write', path: 'p', bump: false, schemaOk: true },
    { t: 'land' },
    { t: 'release' },
  ]).flat();
}
function twoWrites(a: Path, b: Path): Act[] {
  return [
    { t: 'write', path: a, bump: false, schemaOk: true },
    { t: 'write', path: b, bump: false, schemaOk: true },
    { t: 'land' },
    { t: 'release' },
    { t: 'land' },
    { t: 'release' },
  ];
}
const WEIGHTS: [number, Draw][] = [...PLAIN, ...OPENINGS];
const TOTAL = WEIGHTS.reduce((n, [x]) => n + x, 0);

// the acts an opening drew: a dismissal is never spliced inside one, so its timing stays as written
const OPENING_ACTS = new WeakSet<Act>();
function schedule(
  rng: () => number,
  steps: number,
  crashes: boolean,
  force?: number,
): Act[] {
  const acts: Act[] = [
    { t: 'load' },
    { t: 'read' },
    { t: 'land' },
    { t: 'release' },
    { t: 'connect' },
  ];
  const at = force === undefined ? -1 : Math.floor(rng() * steps * 0.6);
  for (let i = 0; i < steps; i++) {
    if (i === at) {
      const drawn = [OPENINGS[force as number][1](rng, crashes)].flat();
      drawn.forEach((a) => OPENING_ACTS.add(a));
      acts.push(...drawn);
    }
    let x = rng() * TOTAL;
    const pick = WEIGHTS.find(([wt]) => (x -= wt) < 0) ?? WEIGHTS[0];
    const drawn = [pick[1](rng, crashes)].flat();
    if (OPENINGS.includes(pick)) drawn.forEach((a) => OPENING_ACTS.add(a));
    acts.push(...drawn);
  }
  return acts;
}

// the floors round, its own seeds and stream: an own write at a path is acknowledged by its
// echo, or by the receipts of a reconnect into the generation held (the echo lost with its connection); then maybe a
// replay cut installed (the own evidence), maybe a peer bump and a policy that forbids the clients to bump there, maybe
// a compaction; a crash; edits held before the reboot's welcome; then a short random tail. It reaches the held edit
// after a cut and after a compaction (E1) and the plain write under a policy that forbids a bump (E7)
function floorsRound(rng: () => number): Act[] {
  const path = pathOf(rng());
  const acts: Act[] = [
    { t: 'load' },
    { t: 'read' },
    { t: 'land' },
    { t: 'release' },
    ...connectAndInstall(),
    ...drain(),
    { t: 'write', path, bump: true, schemaOk: true },
    { t: 'land' },
    { t: 'release' },
  ];
  if (rng() < 0.5) acts.push(...drain());
  else
    acts.push(
      { t: 'relay', pick: 0.99 },
      { t: 'persist', n: 9 },
      { t: 'drop' },
      ...connectAndInstall(),
      ...drain(),
    );
  if (rng() < 0.6) acts.push({ t: 'cut', policy: 'replay' }, ...drain());
  if (rng() < 0.3) acts.push({ t: 'peer', path, bump: true }, ...drain());
  if (rng() < 0.4) acts.push({ t: 'policy', path, bump: false });
  if (rng() < 0.6)
    acts.push(
      { t: 'compact', fails: false, prune: rng() < 0.5 },
      { t: 'land' },
      { t: 'release' },
    );
  acts.push(
    { t: 'crash', inflightLands: rng() < 0.5 },
    { t: 'load' },
    { t: 'read' },
    { t: 'land' },
    { t: 'release' },
  );
  for (let n = 1 + Math.floor(rng() * 2); n > 0; n--)
    acts.push(
      {
        t: 'write',
        path: rng() < 0.8 ? path : pathOf(rng()),
        bump: rng() < 0.3,
        schemaOk: true,
      },
      { t: 'land' },
      { t: 'release' },
    );
  acts.push(...connectAndInstall(), ...drain());
  acts.forEach((a) => OPENING_ACTS.add(a));
  const total = PLAIN.reduce((n, [x]) => n + x, 0);
  for (let i = 0; i < 20; i++) {
    let x = rng() * total;
    const pick = PLAIN.find(([wt]) => (x -= wt) < 0) ?? PLAIN[0];
    acts.push(...[pick[1](rng, true)].flat());
  }
  return acts;
}

function planOf(rng: () => number): AppPlan {
  // 64 draws once spent on report hooks that threw: still drawn, so every schedule stays as it was
  for (let i = 0; i < 64; i++) rng();
  const writes = Array.from({ length: 64 }, () =>
    rng() < 0.2 ? { path: pathOf(rng()), bump: rng() < 0.3 } : null,
  );
  return {
    writeOnStatus: (n) => (n < 64 ? writes[n] : null),
  };
}
// the application's dismissals, from a second stream so the schedule's own draws are unchanged: at
// arbitrary steps, and half the time right before a crash; never inside an opening (a dismissal submits a record,
// which would shift the batches an opening's lands are written against)
function withDismissals(acts: readonly Act[], seed: number): Act[] {
  const rng = rngOf(seed ^ 0x5bd1e995);
  const out: Act[] = [];
  for (const a of acts) {
    const x = rng();
    if (!OPENING_ACTS.has(a) && (a.t === 'crash' ? x < 0.5 : x < 0.05))
      out.push({ t: 'dismiss', pick: rng() });
    out.push(a);
  }
  return out;
}

// the host's policy on bumps, from a third stream so the schedule's and the dismissals' draws are
// unchanged: now and then it switches whether the clients may bump at a path; never inside an opening
function withPolicy(acts: readonly Act[], seed: number): Act[] {
  const rng = rngOf(seed ^ 0x27d4eb2f);
  const may = new Map<Path, boolean>();
  const out: Act[] = [];
  for (const a of acts) {
    if (!OPENING_ACTS.has(a) && rng() < 0.02) {
      const path = pathOf(rng());
      const bump = !(may.get(path) ?? true);
      may.set(path, bump);
      out.push({ t: 'policy', path, bump });
    }
    out.push(a);
  }
  return out;
}

// ---------------------------------------------------------------- re-declared from session-journal.model.spec.ts,
// lines 1582 to 1612 (`run`, without its checks) and 1643 to 1667 (the faithful sweep's sizes and worlds)

type RunOpts = {
  steps?: number;
  crashes?: boolean;
  crashAt?: number;
  force?: number;
  shaped?: boolean;
};
type Run = { readonly w: World; readonly label: string };
function runWorld(seed: number, o: RunOpts = {}): Run {
  const rng = rngOf(seed);
  const drawn = o.shaped
    ? floorsRound(rng)
    : schedule(rng, o.steps ?? 90, o.crashes ?? true, o.force);
  if (o.crashAt !== undefined)
    drawn.splice(o.crashAt, 0, {
      t: 'crash',
      inflightLands: seed % 2 === 0,
      keepConn: seed % 3 === 0,
    });
  const w = new World({}, planOf(rng));
  const acts = withPolicy(withDismissals(drawn, seed), seed);
  for (const a of acts) w.exec(a);
  w.settle();
  const label = `seed ${seed}${o.crashAt === undefined ? '' : ` crash at ${o.crashAt}`}${o.force === undefined ? '' : ` opening ${o.force}`}${o.shaped ? ' floors round' : ''}`;
  return { w, label };
}

const SEEDS = 300;
const CRASH_SEEDS = 12;
const CRASH_STEPS = 40;
const FORCED = 30;
const FLOORS_ROUNDS = 40;
function* faithfulWorlds(part: 'plain' | 'crash' | 'forced' | 'floors') {
  if (part === 'plain')
    for (let s = 1; s <= SEEDS; s++) yield runWorld(s * 7919);
  if (part === 'crash')
    for (let s = 1; s <= CRASH_SEEDS; s++)
      for (let k = 0; k <= CRASH_STEPS + 5; k++)
        yield runWorld(s * 104729, {
          steps: CRASH_STEPS,
          crashes: false,
          crashAt: k,
        });
  if (part === 'forced')
    for (let s = 1; s <= FORCED; s++)
      for (let o = 0; o < OPENINGS.length; o++)
        yield runWorld(s * 15485863 + o, { force: o });
  if (part === 'floors')
    for (let s = 1; s <= FLOORS_ROUNDS; s++)
      yield runWorld(s * 32452843, { shaped: true });
}

// re-declared from session-journal.model.spec.ts, lines 1687 to 1693: a journal's landed batches split at its
// clears
type J = Storage<Rec, S>;
function segments(st: J): Landed<Rec>[][] {
  const out: Landed<Rec>[][] = st.clears.map(() => []);
  out.push([]);
  for (const b of st.history)
    out[st.clears.filter((c) => c < b.seq).length].push(b);
  return out;
}

// ---------------------------------------------------------------- the mapping

const versionOf = (key: string): number =>
  Number(key.slice(key.lastIndexOf('@') + 1));
const originOf = (key: string): string => key.slice(0, key.lastIndexOf('@'));

function envOf(w: Write): OpEnvelope {
  return {
    proto: OP_PROTO_VERSION,
    instance: w.inst,
    origin: w.o,
    writer: 'w',
    version: w.v,
    hlc: { p: w.v, l: 0 },
    policyVersion: 0,
    ops: w.seed
      ? [{ kind: 'set', path: [], next: w.content, cites: [], epoch: 0 }]
      : [
          {
            kind: 'set',
            path: [w.path],
            next: w.content,
            cites: w.cites.map((c) => ({
              origin: originOf(c),
              hlc: { p: versionOf(c), l: 0 },
            })),
            epoch: w.epoch,
          },
        ],
    ...(w.seed ? { seed: true as const } : {}),
  };
}

const keyed = (key: string) => ({
  origin: originOf(key),
  version: versionOf(key),
});

// a model record as a real one; the model's seed `write` is held until its `seed` record arrives
function mapRecord(
  r: Rec,
  held: Write | null,
): { readonly rec: JournalRecord | null; readonly held: Write | null } {
  switch (r.k) {
    case 'born':
      return { rec: { k: 'born', origin: r.origin }, held: null };
    case 'write':
      if (r.w.seed) return { rec: null, held: r.w };
      return {
        rec: {
          k: 'write',
          env: envOf(r.w),
          intent: {
            raws: [{ kind: 'set', path: [r.w.path], next: r.w.content }],
            bump: r.w.bump,
          },
        },
        held: null,
      };
    case 'seed':
      if (!held || `${held.o}@${held.v}` !== r.key)
        throw new Error(`a seed record without its write: ${r.key}`);
      return {
        rec: {
          k: 'seed',
          env: envOf(held),
          carried: r.carried.map(versionOf),
          conflicts: r.conflicts.map(versionOf),
          ...(r.schema === undefined ? {} : { schema: r.schema }),
        },
        held: null,
      };
    case 'adopted':
      return {
        rec: {
          k: 'adopted',
          gen: {
            lineage: r.gen.lineage,
            instance: r.gen.inst,
            index: r.gen.index,
            replayBase: r.gen.replayBase,
          },
          ...(r.evidence
            ? {
                evidence: r.evidence.map(([path, epoch]) => ({
                  path: [path],
                  epoch,
                })),
              }
            : {}),
        },
        held: null,
      };
    case 'acked':
      return {
        rec: {
          k: 'acked',
          ...keyed(r.key),
          ...(r.receipt ? { receipt: true as const } : {}),
        },
        held: null,
      };
    case 'judged':
      return {
        rec: { k: 'judged', ...keyed(r.key), verdict: r.verdict },
        held: null,
      };
    case 'reported':
      return {
        rec: { k: 'reported', ...keyed(r.key), verdict: r.verdict },
        held: null,
      };
    case 'answered':
      return {
        rec: {
          k: 'answered',
          ...keyed(r.key),
          how: r.how,
          replacement: r.replacement === null ? null : versionOf(r.replacement),
        },
        held: null,
      };
  }
}

// ---------------------------------------------------------------- the projection

type View = {
  readonly origin: string | null;
  readonly versionHigh: number;
  readonly clockHigh: number;
  readonly gen: string | null;
  readonly pending: readonly number[];
  readonly bindings: readonly (string | null)[];
  readonly sendQueue: readonly number[];
  readonly seed: {
    readonly version: number;
    readonly schema: number;
    readonly parks: readonly number[];
    readonly conflicts: readonly number[];
  } | null;
  readonly lost: {
    readonly version: number;
    readonly parked: readonly number[];
    readonly conflicts: readonly number[];
  } | null;
  readonly held: readonly (readonly [number, string])[];
  readonly unstored: readonly (readonly [number, string])[];
  readonly floors: readonly number[];
  readonly restore: readonly number[];
};

const sorted = (xs: Iterable<number>): number[] =>
  [...xs].sort((a, b) => a - b);
const genText = (
  g: { lineage: string; index: number; replayBase?: number } | null,
  instance: string | undefined,
): string | null => (g ? `${g.lineage}/${instance}/${g.index}` : null);

function modelView(full: S): View {
  const c = compactState(full, {});
  const pending = modelPending(c);
  const ps = modelPendingSeed(c);
  const listed = new Set([...modelHeld(c), ...obligations(c).map(([k]) => k)]);
  const parks = modelParkedBy(c, ps);
  const out = new Set([...parks, ...modelLostParked(c)]);
  const seedAt = ps ? pending.indexOf(ps) : -1;
  const sd = ps ? c.seeds.get(ps) : undefined;
  const versionHigh = Math.max(0, ...c.clock.values());
  return {
    origin: c.origin,
    versionHigh,
    clockHigh: versionHigh,
    gen: c.adopted
      ? `${genText(c.adopted, c.adopted.inst)}/${c.adopted.replayBase}`
      : null,
    pending: pending.map(versionOf),
    bindings: pending.map((k) => {
      const b = c.binding.get(k);
      return b ? genText(b, b.inst) : null;
    }),
    sendQueue: c.adopted
      ? pending.filter((k) => c.binding.has(k) && !out.has(k)).map(versionOf)
      : [],
    seed:
      ps && sd
        ? {
            version: versionOf(ps),
            schema: sd.schema,
            parks: sorted([...parks].map(versionOf)),
            conflicts: sorted(
              sd.conflicts.filter((k) => listed.has(k)).map(versionOf),
            ),
          }
        : null,
    lost: c.lost
      ? {
          version: versionOf(c.lost.key),
          parked: sorted(modelLostParked(c).map(versionOf)),
          conflicts: sorted(
            c.lost.conflicts.filter((k) => listed.has(k)).map(versionOf),
          ),
        }
      : null,
    held: modelHeld(c).map(
      (k) => [versionOf(k), c.judged.get(k) as string] as const,
    ),
    unstored: obligations(c).map(([k, v]) => [versionOf(k), v] as const),
    floors: PATHS.map((p: Path) => modelFloors(c, {}).get(p) ?? 0),
    restore: pending.slice(Math.max(seedAt, 0)).map(versionOf),
  };
}

function realView(s: JournalState): View {
  const ps = pendingSeed(s);
  const lost = lostSeed(s);
  const pending = s.entries.filter((e) => e.verdict === null);
  return {
    origin: s.origin,
    versionHigh: s.versionHigh,
    clockHigh: s.clockHigh?.p ?? 0,
    gen: s.gen ? `${genText(s.gen, s.gen.instance)}/${s.gen.replayBase}` : null,
    pending: pendingEnvelopes(s).map((e) => e.version),
    bindings: pending.map((e) =>
      e.bind ? genText(e.bind, e.bind.instance) : null,
    ),
    sendQueue: sendQueue(s).map((e) => e.version),
    seed: ps
      ? {
          version: ps.env.version,
          schema: ps.schema,
          parks: sorted(parkedBySeed(s)),
          conflicts: sorted(ps.conflicts),
        }
      : null,
    lost: lost
      ? {
          version: lost.version,
          parked: sorted(lost.parked),
          conflicts: sorted(lost.conflicts),
        }
      : null,
    held: heldConflicts(s).map((h) => [h.env.version, h.verdict] as const),
    unstored: unstoredWrites(s).map((u) => [u.env.version, u.verdict] as const),
    floors: PATHS.map((p: Path) => floorAt(s, [p])),
    restore: restoreInput(s).envs.map((e) => e.version),
  };
}

// ---------------------------------------------------------------- the comparison

type Tally = { worlds: number; journals: number; records: number };
const recText = (r: Rec): string => JSON.stringify(r);

// how often the sweep reached each shape the comparison must see, over every part
const REACH = new Map<string, number>();
const reach = (what: string): void => {
  REACH.set(what, (REACH.get(what) ?? 0) + 1);
};
const REACHED = [
  'a seed record',
  'a seed record carrying what an earlier seed carried',
  'a seed judged seeded or order',
  'a write recorded behind a refused seed',
  'a pending seed that parks writes',
  'a pending carried write with an epoch above 0',
  'a receipt ack at an install of another generation',
  'a receipt ack at an install of the generation held',
  'an adopted of the generation held with evidence',
  'a floor from the evidence',
  'a held conflict',
  'an open entry of unstored',
  'a pending seed that lists a write not stored',
  'a refused seed that lists a write not stored',
  'a reported that closes an entry',
  'an answered re-author',
  'an answered discard',
  'a write recorded before the first adopted',
] as const;

function reachOf(before: JournalState, r: JournalRecord, after: JournalState) {
  const pendingAt = (v: number) =>
    before.entries.some((e) => e.env.version === v && e.verdict === null);
  if (r.k === 'seed') {
    reach('a seed record');
    if (r.carried.some((v) => before.carried.includes(v)))
      reach('a seed record carrying what an earlier seed carried');
  }
  if (r.k === 'judged' && before.seed?.version === r.version)
    if (r.verdict === 'seeded' || r.verdict === 'order')
      reach('a seed judged seeded or order');
  if (r.k === 'write' && before.lost)
    reach('a write recorded behind a refused seed');
  if (r.k === 'write' && before.gen === null)
    reach('a write recorded before the first adopted');
  if (parkedBySeed(after).length) reach('a pending seed that parks writes');
  if (
    after.entries.some(
      (e) =>
        e.verdict === null &&
        after.carried.includes(e.env.version) &&
        e.env.ops.some((op) => op.epoch > 0),
    )
  )
    reach('a pending carried write with an epoch above 0');
  if (r.k === 'acked' && r.receipt && pendingAt(r.version)) {
    const e = before.entries.find((x) => x.env.version === r.version);
    if (
      e &&
      e.env.ops.some((op) => op.epoch > 0) &&
      !before.carried.includes(r.version)
    )
      reach(
        before.changed
          ? 'a receipt ack at an install of another generation'
          : 'a receipt ack at an install of the generation held',
      );
  }
  if (
    r.k === 'adopted' &&
    before.gen?.instance === r.gen.instance &&
    (r.evidence ?? []).some((x) => x.epoch > 0)
  )
    reach('an adopted of the generation held with evidence');
  if (after.evidence.some((x) => x.epoch > 0))
    reach('a floor from the evidence');
  if (heldConflicts(after).length) reach('a held conflict');
  if (unstoredWrites(after).length) reach('an open entry of unstored');
  const notStored = new Set(unstoredWrites(after).map((u) => u.env.version));
  if (after.seed?.conflicts.some((v) => notStored.has(v)))
    reach('a pending seed that lists a write not stored');
  if (after.lost?.conflicts.some((v) => notStored.has(v)))
    reach('a refused seed that lists a write not stored');
  if (
    r.k === 'reported' &&
    unstoredWrites(after).length < unstoredWrites(before).length
  )
    reach('a reported that closes an entry');
  if (r.k === 'answered' && r.how === 'reauthor')
    reach('an answered re-author');
  if (r.k === 'answered' && r.how === 'discard') reach('an answered discard');
}

// the first difference of one segment, or null; every record of the segment is folded by both
function compareSegment(recs: readonly Rec[], tally: Tally): string | null {
  const model = initialState();
  let real: JournalState = INITIAL_JOURNAL_STATE;
  let held: Write | null = null;
  for (let i = 0; i < recs.length; i++) {
    const r = recs[i];
    applyRecord(model, r);
    const m = mapRecord(r, held);
    held = m.held;
    if (!m.rec) continue;
    if (!isJournalRecord(m.rec))
      return `record ${i} maps to a record the validator refuses: ${JSON.stringify(m.rec)}`;
    const before = real;
    try {
      real = foldJournal(before, m.rec);
    } catch (e) {
      const from = Math.max(0, i - 12);
      return [
        `the fold throws at record ${i} ${recText(r)}: ${(e as Error).message}`,
        `records ${from} to ${i}:`,
        ...recs.slice(from, i + 1).map((x, j) => `  ${from + j} ${recText(x)}`),
      ].join('\n');
    }
    const fromParsed = foldJournal(
      JSON.parse(JSON.stringify(before)) as JournalState,
      m.rec,
    );
    tally.records++;
    reachOf(before, m.rec, real);
    const parsed = JSON.parse(JSON.stringify(real)) as unknown;
    if (!isJournalState(parsed))
      return `the state after record ${i} is refused by the validator after a JSON round trip`;
    if (JSON.stringify(fromParsed) !== JSON.stringify(real))
      return `folding record ${i} on from the JSON copy of the state gives another state`;
    const want = modelView(model);
    const got = realView(real);
    const a = JSON.stringify(want);
    const b = JSON.stringify(got);
    if (a !== b) {
      const diff = (Object.keys(want) as (keyof View)[])
        .filter((k) => JSON.stringify(want[k]) !== JSON.stringify(got[k]))
        .map(
          (k) =>
            `${k}: model ${JSON.stringify(want[k])}, real ${JSON.stringify(got[k])}`,
        );
      const from = Math.max(0, i - 12);
      return [
        `after record ${i} ${recText(r)}:`,
        ...diff,
        `records ${from} to ${i}:`,
        ...recs.slice(from, i + 1).map((x, j) => `  ${from + j} ${recText(x)}`),
      ].join('\n');
    }
  }
  if (held)
    return `a seed write with no seed record after it: ${JSON.stringify(held)}`;
  return null;
}

function compareWorld(run: Run, tally: Tally): string | null {
  tally.worlds++;
  for (const [j, st] of run.w.journals().entries()) {
    for (const seg of segments(st)) {
      tally.journals++;
      const d = compareSegment(
        seg.flatMap((b) => b.recs),
        tally,
      );
      if (d) return `${run.label}, journal ${j}: ${d}`;
    }
  }
  return null;
}

function sweepPart(part: 'plain' | 'crash' | 'forced' | 'floors') {
  const tally: Tally = { worlds: 0, journals: 0, records: 0 };
  const findings: string[] = [];
  for (const run of faithfulWorlds(part)) {
    const d = compareWorld(run, tally);
    if (d) findings.push(d);
  }
  return { tally, findings };
}

describe('session journal fold against the client model, record by record', () => {
  for (const part of ['plain', 'crash', 'forced', 'floors'] as const)
    it(`the ${part} worlds of the faithful sweep agree after every record`, () => {
      const { tally, findings } = sweepPart(part);
      expect(tally.worlds).toBeGreaterThan(0);
      expect(tally.records).toBeGreaterThan(tally.worlds);
      console.log(
        `transcription ${part}: ${tally.worlds} worlds, ${tally.journals} journal segments, ${tally.records} records, ${findings.length} differing`,
      );
      expect(findings.slice(0, 3)).toEqual([]);
    }, 600_000);

  it('the sweep reached every shape the comparison must see', () => {
    console.log(
      `transcription reach: ${REACHED.map((x) => `${x} ${REACH.get(x) ?? 0}`).join('; ')}`,
    );
    expect(REACHED.filter((x) => !REACH.get(x))).toEqual([]);
  });
});
