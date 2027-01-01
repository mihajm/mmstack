// ─────────────────────────────────────────────────────────────────────────────
// Generation-cut proof, round 9: ledger suppression, rehydration owed, ingress
// consistency, the exact T1 domain, client-declared census readiness, the uniform citation gate;
// the honest stamping discipline, the out-of-production peer residual, acknowledged-effect LIVENESS in
// the ledger, retention of the cut source before any discharge; r9: positional array merge PROVEN into
// the T1 domain, the N8 container step, the owed-install pin and the NO-PERSIST replica as default.
// A cut is a DECLARED HISTORY RESET: (T1) the seed preserves the room STRUCTURALLY — every live
// sibling of every kept register with full identity, dropping only registers no SELECTING fold can
// observe; (T2) seed, authority reset and tail handling conform to the specification; (T3) no
// acknowledged write is lost or applied twice across cut + crash + reload — its sibling retained and
// LIVE (unless an acknowledged cite requires its suppression) or discharged, never discharged while
// hidden, absent or altered, and every supersession it acknowledged still SUPPRESSING what it cited; plus liveness
// under a hard tombstone budget (D11). The compaction theorem must still hold WITHIN a generation.
//
// Ruled physics modeled here: D4′ seed (original dots) with the D-a′ FOLD-INDEPENDENT keep rule and
// D3″ baselines; D5′ verbatim replay with ONE pre-check per envelope; D-f TWO-REGIME covers with the
// CUT as boundary (`preCutMax`), frozen seed extent, floored exemption — applied by the relay to
// EVERY envelope, fresh or replayed (one gate, no wire discriminator); D6′ `Applied |
// Conflict` with relay refusals landing in Conflict (D-b), journaled (D-b′), REPLIED to every resend
// (D-b″, a restart resends its outbox) and followed by a durable REHYDRATION OWED until a welcome at
// or past the refusal installs; D7 exact-range receipts keyed by ENVELOPE origin, read by
// the trim as exact MEMBERSHIP of the version in the union over every instance of the origin
// (a replay is receipted under its own instance; an origin's versions never repeat); D9
// ordering; D-c consensus as a CLIENT-DECLARED ready state; D-d welcomes as reorderable
// messages, atomic installation, a persisted client record (generation fields, owed flag, peer-held
// set) with crash points; a same-generation snapshot is installed only if it is not older than
// RELAY-sequenced traffic already delivered, deduplicated echoes included, and peer-held envelopes
// are re-ingested after it; D-e the authored envelope (op list + one bump flag).
// HONEST STAMPING DISCIPLINE: a replica's fresh writes (re-authors included) cite only dots it
// received FROM THE RELAY (welcome or sequenced delta) or its own earlier dots — never a peer-held
// copy of another origin's dot; it still FOLDS peer copies for display (`Replica.rk` is the view it
// stamps from). The fact behind it: the downstream application ingests document envelopes from the relay socket only
// (`session.ts` `case 'env'`; `peer-links.ts` carries no envelopes), and mmstack's relay-less
// `webrtc-mesh` mode has no relay and therefore no cut. So a relay refusal of an honest fresh write
// is unreachable (`D6-fresh`, asserted); the model's peer channel is an ADVERSARIAL SUPERSET, and
// n42 lets fresh writes cite it (r6) — refusals then land in Conflict, never divergence.
// What the gate proves: `covers` is an UPPER BOUND per origin — a greater retained stamp of
// the same origin covers a smaller one — not exact admission evidence for the cited dot. The
// `T3-resurrect` argument rests on origin FIFO (an honest later envelope cannot overtake an
// unadmitted earlier one of its origin, A1), honest provenance and exact receipts (D7).
//
// Subjects are the REAL relay register store and the REAL client fold (selecting configurations:
// default, one custom per-path selecting fold; residual configurations: `preserve`, a custom
// synthesizing fold). Every oracle is independent of the subjects: the D-f covers oracle, the structural T1
// oracle, the T3 acknowledged-effect ledger (retention, expected LIVENESS and suppression, own
// liveness over the checkpoint) and the delivered-history / owed-rehydration records read plain data; none calls the
// store's `covers` or `maxEpoch`, a fold or a materializer.
//
// NON-COVERAGE and PRECONDITIONS (declared; a review reads source against this list):
// - transport loss beyond A1 (per-origin FIFO, in-order resend); the ghost writer is the only A1
//   violator and writes into whatever generation is current (excluded from `T3-resurrect`);
//   successful acknowledgments reach the author as the relay's answer to its own send, used ONLY for
//   its ready declaration — trimming uses receipts in welcomes alone (every ack lost = the
//   worst case for D7); refusals are replies, delivered synchronously, repeated on every resend;
//   ready declarations are synchronous messages (a delayed or false one = n39's dishonest case);
// - a delivery to a replica is a RELAY delta (sequenced) iff the relay had admitted the envelope
//   when it was delivered, else a PEER copy (unsequenced); welcomes are reorderable (more adversarial
//   than one FIFO relay socket; the end-of-run drain uses FIFO after one overtaking round);
// - CLIENT RECORD (r9, as in the real client): NO registers and NO sequence knowledge —
//   tail (outbox, replay cursor, intents), conflicts, owed snapshot, generation fields, admission
//   evidence, emission floors; a restart re-applies its pending writes, shows no compared view and
//   replays nothing until a welcome installs (asked for without seq, outbox resent first). The old
//   persisting replica is a variant (`persistRegisters`), swept too. r9's `T3-recrash` (a replay on
//   the wire + a crash before its record + a second cut ⇒ the original entry escaped the (origin,
//   instance, version) trim and was admitted twice) is CLOSED by the receipt trim and ASSERTED (r9.1); n45
//   restores the per-instance trim;
// - storage-adapter atomicity: the relay journal/checkpoint and the client record are persisted
//   atomically per unit (S4 owns the adapter); client crash points are modeled at the record
//   boundary (replay dequeue / outbox / local ingest / classification; install stages; between a
//   relay refusal and the persisted Conflict), not inside an adapter;
// - the conflict UI; the user's choice between discard and re-author is a coin flip;
// - the census LIFECYCLE above the declared flag: countdowns, thresholds, per-threshold defaults,
//   agent auto-votes, lobby-vs-gain for joiners (the downstream application's half of D-c);
// - policy-version / authority-table changes across generations (`canBump` is constant per run);
// - clock skew beyond HLC well-formedness (one global harness clock);
// - OUT-OF-PRODUCTION RESIDUAL: a THIRD party never learns of a refusal (refusals are replies
//   to the author), so a peer copy of a refused envelope stays held until its origin's later
//   admission shows it skipped, or the next cut — `peerRefusedRetained`, REPORTED, never asserted.
//   Production relay rooms carry no peer copies of document ops; refusal broadcast is not modeled
//   (a named future);
// - the application store: fold deltas are CONSUMED and counted per fold lifetime and intent
//   (T3-apply counts actual ingest invocations), not applied to an application store;
// - a client learns first stamps from every envelope it ingests (welcome, relay delta, peer copy,
//   own write) — one admission structure; any lead or lag against the relay's view yields only a
//   relay refusal ⇒ Conflict (D-b), never an admission of an uncovered cite (tripwire);
// - BUDGET: the HARD budget (fixed per run) is evaluated after every admitted commit and at every
//   step end, never waiting for quiescence; the RELATIVE and SOFT budgets and their scheduler
//   (quiet-commit detection, `MESH_*` defaults) are NOT modeled — the fixed hard budget is the oracle
//   of the hard path only;
// - T1 DOMAIN (widened by r9): T1 is a THEOREM for a ROOTED room whose
//   ROOT register holds a live `set` folded by a SELECTING fold (a CONTRIBUTING root), SELECTING
//   folds (the output at a path is one live sibling's kind and value, or abstention) or the
//   POSITIONAL ARRAY fold everywhere else, and arrays as UNIT values (no register below an array
//   path). POSITIONAL ARRAY MERGE: PROVEN r9 — the real `positional` merge,
//   folded by the real fold (`mergeFold(positional)` via a policy; `noPolicyFold` by default), is
//   PATH-CLOSED (L1: every key/index of its output is held by a live `set` sibling value at the
//   register; the ancestor `prev` decides, never contributes), so no register D-a′ drops lies inside
//   its output (L2: the containment clause already keeps every such tombstone) and materialization
//   under it is identical across every reaper/consensus cut (`T1-positional`, asserted; lemmas
//   `positional-closure`, asserted, checked at every cut over every register; the no-policy default's
//   differential is `T1-diff`). Everything else is a DECLARED RESIDUAL, reported and pinned, never
//   asserted: synthesizing folds (`preserve` marker keys, `mergeFold` over `prev` for non-arrays,
//   custom synthesizing folds — `T1-residual`), an abstaining root (vivification lost), index-mode
//   registers below arrays (`T1-index`: the contrast, reported; 0 departures so far — the lemmas
//   cover them too).
//   DOWNSTREAM APPLICATION: (1) rooms configure `policies: []`, so every path incl. the root folds by the
//   default fold — SELECTING, except that an array-valued winner folds POSITIONALLY (`noPolicyFold`,
//   op-sync.ts:763–771) — now in the domain; (2) the sync layer diffs arrays as UNITS by default
//   (`arrays: 'unit'`): no register below an array path; (3) every room starts from a genesis/
//   migration root `set` (S2 asserts it at boot). So the application's default configuration is in the domain
//   for every register (S5's fold-domain assertion: no policy beyond the defaults);
// - VALUE/PATH DOMAIN: plain JSON values (r9: array-valued writes of scalars, records and nested
//   arrays with `prev` as the sync layer's diff carries it, on a second rng stream; index-mode runs
//   add per-slot ops below them; a materialized value that would not survive JSON is never carried
//   as `prev`); present-`undefined` appears only in a pin;
//   string keys, the store keys a path by `String(segment)` joined with the unit separator, so the
//   PATH ENCODING precondition is: no empty segment and no segment containing a control character.
//   The real `validateEnvelope` rejects control characters (`path-control`), duplicate paths
//   (`dup-path`) and, since S2, an empty segment (`path-empty`: `['']` would collide with the root
//   register, pinned); every envelope the harness puts on the wire passes `validateEnvelope`
//   (class `wire`);
// - ROOTED rooms: the genesis carries a root register (the migration document); rootless
//   vivification is pinned, not covered;
// - MIGRATION / ROLLBACK scope: their seeds are a SUPPLIED value (the source's default-fold
//   materialization, or the selected historical snapshot), minted as one root sibling; no schema
//   transformation is verified and preservation is relative to the selected source, default fold
//   only; the T3 ledger treats such a cut as discharging every acknowledged op (declared loss).
//
// THE JOURNALED CLIENT (protocol 6). Where it and the text above differ, this part wins; this file now
// models:
// - receipts on the wire are flat: one set of exact version ranges per origin for the lineage. The
//   model's per-instance split is its own bookkeeping only (`T3-recrash`);
//   `receiptsWire` hands the real `trimByReceipts` the union, the trim the file's own rule states;
// - one origin per journal: a reboot continues its origin and its version counter;
// - a restart sends nothing before its welcome; the welcome's install resends the outbox;
// - the client record holds no admission evidence: a restart takes it from its welcome.
// RETIRED parts (each rule is proven where named):
// - the pin of a restart that resends before its welcome, on the persisting
//   replica, with the seq-keyed owed flag. The reboot rule: `session-journal.model.spec.ts`, law
//   `beforeWelcome` and its mutant "a reboot sends before its welcome"; the refusal debt:
//   `session-handshake.model.spec.ts`, laws [laterAnswer] and [debtEnds], pins "an immediate refusal,
//   then an unprompted cut welcome, then the answer" and "two debts, and the answer to a hello sent
//   between them";
// - the `recordNoAdmission` neuter: its subject, admission evidence in the client record, is gone;
//   the record without it is the base now, asserted clean by the pin of that name.
// - the N6 pin ("an install BELOW the owed seq must not clear `rehydrateOwed`") and the `owedClears`
//   neuter: they pinned the real `owedAfterInstall`, which the client no longer has; its snapshot
//   debt is by request id, proven in `session-handshake.model.spec.ts`, laws [laterAnswer]
//   and [debtEnds].
// THE MODEL'S DEBT: `owedAfterRefusal` and `owedAfterInstall` below are the model's own abstraction
// of the snapshot debt (by seq), kept so its schedules run; they are not the client's rule, which
// is proven in `session-handshake.model.spec.ts`, laws [laterAnswer] and [debtEnds].
// REAL functions called here: `admitLocal`, `uncoveredCites`, `trimByReceipts`, `welcomeVerdict`,
// `readyValue`.
// D6′ identity (per seed): the seeds with a residual refusal are the seeds failing
// `D6-residual`; the restart rule reaches one seed more than once, so occurrences are reported only.
// ─────────────────────────────────────────────────────────────────────────────
import {
  type Dot,
  type Key,
  MESH_PROTO_VERSION,
  type OpEnvelope,
  type RegisterCheckpoint,
  type SyncOp,
  type SyncSibling,
  createRegisterStore,
  validateEnvelope,
} from '@mmstack/mesh-protocol';
import { type FoldFn, createConvergingApply } from '@mmstack/primitives/core';
import { describe, expect, it } from 'vitest';
import {
  FINDINGS,
  PEER_CHANNEL,
  run,
  ALL,
  type Gen,
  INITIAL,
  type JournalEntry,
  type LRec,
  type OCite,
  type OEnv,
  R,
  type RelayCore,
  SELECTING_CFGS,
  STEPS,
  type TailEntry,
  type Variant,
  W,
  type World,
  applyEntry,
  atEpoch,
  author,
  beyondPeer,
  clean,
  clearOp,
  committed,
  compareHlc,
  consensusCheck,
  copyTo,
  cut,
  delOp,
  deliverWelcome,
  droppableTombstones,
  droppableTombstonesScan,
  enforceBudget,
  excessWater,
  finalClassification,
  flush,
  gkey,
  lAck,
  lCut,
  lHidden,
  lMissing,
  lSuppress,
  lastTail,
  learn,
  loneTombstones,
  lookup,
  materializeRegs,
  newAdmission,
  newLedger,
  oFoldAt,
  oIndexMode,
  oKept,
  oPathKey,
  oPositional,
  oPreCutMax,
  oStructural,
  oUncovered,
  oView,
  observe,
  okWorld,
  oracleDecide,
  outcome,
  outcomeOf,
  owner,
  pathKey,
  pcanon,
  postWelcome,
  press,
  reaperSeed,
  receiptsCanon,
  relayCheckpoint,
  relayCrash,
  relayRecover,
  relayValue,
  reload,
  replayAll,
  replayStep,
  resolve,
  rootSibling,
  setConnected,
  setOp,
  sweep,
  sync,
  toRelay,
  toReplica,
} from './generation-cut.model.support';

describe('generation cut: the covers oracle on its own', () => {
  const sib = (origin: string, p: number): OCite => ({
    origin,
    hlc: { p, l: 0 },
  });
  const seed = [{ path: ['x'], siblings: [sib('A', 10), sib('B', 20)] }];
  const pre = oPreCutMax([sib('A', 12), sib('B', 20), sib('D', 15)]);
  const env = (cites: OCite[], path = ['x']): OEnv => ({
    origin: 'C',
    hlc: { p: 30, l: 0 },
    ops: [{ path, cites }],
  });
  it('a cite of either retained sibling — winner or loser — is covered', () => {
    const s = oView(seed, pre, []);
    expect(oracleDecide(s, env([sib('A', 10)]))).toBe('apply');
    expect(oracleDecide(s, env([sib('B', 20)]))).toBe('apply');
  });
  it('a pre-cut dot the seed does not reach is uncovered, whatever the generation wrote since', () => {
    const later: OEnv = {
      origin: 'A',
      hlc: { p: 40, l: 0 },
      ops: [{ path: ['x'], cites: [sib('B', 20)] }],
    };
    const s = oView(seed, pre, [later]);
    expect(oracleDecide(s, env([sib('D', 15)]))).toBe('conflict');
    expect(oracleDecide(s, env([sib('A', 12)]))).toBe('conflict'); // A's newer sibling (40) says nothing about 12
    expect(
      oUncovered(s, {
        origin: 'C',
        hlc: { p: 30, l: 0 },
        ops: [{ path: ['x'], cites: [sib('A', 12), sib('D', 15)] }],
      }),
    ).toHaveLength(2);
  });
  it('a dot between the cut and the first write of its origin since is uncovered, however much the origin wrote after', () => {
    const since: OEnv = {
      origin: 'A',
      hlc: { p: 40, l: 0 },
      ops: [{ path: ['x'], cites: [] }],
    };
    const s = oView(seed, pre, [since]);
    expect(oracleDecide(s, env([sib('A', 14)]))).toBe('conflict');
    expect(oracleDecide(s, env([sib('A', 40)]))).toBe('apply');
  });
  it('a new-generation dot is covered by the generation registers (sibling or mark); a create with no cites applies', () => {
    const e1: OEnv = {
      origin: 'E',
      hlc: { p: 50, l: 0 },
      ops: [{ path: ['x'], cites: [] }],
    };
    const e2: OEnv = {
      origin: 'A',
      hlc: { p: 60, l: 0 },
      ops: [{ path: ['x'], cites: [sib('E', 50)] }],
    };
    const s = oView(seed, pre, [e1, e2]);
    expect(oracleDecide(s, env([sib('E', 50)]))).toBe('apply');
    expect(oracleDecide(s, env([sib('A', 60)]))).toBe('apply');
    expect(oracleDecide(s, env([], ['fresh']))).toBe('apply');
  });
  it('path identity is the store identity: a numeric and a string segment are one register', () => {
    const s = oView([{ path: ['1'], siblings: [sib('A', 10)] }], pre, []);
    expect(oracleDecide(s, env([sib('A', 10)], [1 as unknown as string]))).toBe(
      'apply',
    );
  });
});

describe('generation cut: the positional path-closure oracle on its own (r9)', () => {
  const arr = (
    origin: string,
    p: number,
    value: unknown,
    prev?: unknown,
  ): SyncSibling => ({
    kind: 'set',
    origin,
    writer: origin,
    hlc: { p, l: 0 },
    epoch: 0,
    value,
    ...(prev === undefined ? {} : { prev }),
  });
  const del = (origin: string, p: number): SyncSibling => ({
    kind: 'delete',
    origin,
    writer: origin,
    hlc: { p, l: 0 },
    epoch: 0,
  });
  const root: RegisterCheckpoint = {
    path: [],
    siblings: [rootSibling('g0', { p: 1, l: 0 }, {})],
    water: {},
  };
  it('the REAL fold merges two concurrent edits of different slots into a value no live sibling holds — path-closed (L1), under the explicit policy and the no-policy default alike', () => {
    const r: RegisterCheckpoint = {
      path: ['l'],
      siblings: [
        arr('A', 5, ['X', 'b'], ['a', 'b']),
        arr('B', 6, ['a', 'Y'], ['a', 'b']),
      ],
      water: {},
    };
    for (const mode of ['policy', 'default'] as const) {
      expect(oFoldAt(r, mode)).toEqual({ value: ['X', 'Y'] });
      expect(oPositional([root, r], mode)).toEqual({
        violations: [],
        folds: 1,
        synth: 1,
        arrays: 1,
      });
    }
  });
  it('records in slots merge key by key over mine ∪ theirs; a key only the ancestor holds is never produced', () => {
    const anc = [{ x: 1, z: 9 }];
    const r: RegisterCheckpoint = {
      path: ['m'],
      siblings: [
        arr('A', 5, [{ x: 1, y: 2 }], anc),
        arr('B', 6, [{ x: 3, z: 9 }], anc),
      ],
      water: {},
    };
    expect(oFoldAt(r, 'policy')).toEqual({ value: [{ x: 3, y: 2 }] }); // z deleted by A, kept by B unchanged ⇒ deleted
    expect(oPositional([root, r], 'policy').violations).toEqual([]);
  });
  it('n44 shape: a NON-path-closed merge (merge = ancestor) yields a key no live sibling holds (L1) and a dropped lone delete there lies inside the output (L2); the real positional fold is closed on the same registers', () => {
    const regs: RegisterCheckpoint[] = [
      root,
      {
        path: ['m'],
        siblings: [
          arr('A', 5, [{}], [{ x: 1 }]),
          arr('B', 6, [{}], [{ x: 1 }]),
        ],
        water: {},
      },
      { path: ['m', 0, 'x'], siblings: [del('C', 7)], water: {} },
    ];
    expect(oKept(regs).has(oPathKey(['m', 0, 'x']))).toBe(false); // no live set contains m.0.x: droppable
    expect(oPositional(regs, 'policy').violations).toEqual([]);
    expect(oPositional(regs, 'ancestor').violations).toEqual([
      'L1 m: the ancestor fold output holds 0.x, no live sibling does',
      'L2 dropped delete at m.0.x lies inside the ancestor fold output at m',
    ]);
    const seed = reaperSeed(regs);
    expect(pcanon(materializeRegs(seed, 'positional'))).toBe(
      pcanon(materializeRegs(regs, 'positional')),
    );
    expect(lookup(materializeRegs(regs, 'ancestor'), ['m'])).toEqual({
      found: true,
      value: [{}],
    });
    expect(lookup(materializeRegs(seed, 'ancestor'), ['m'])).toEqual({
      found: true,
      value: [{ x: 1 }],
    }); // the dropped delete un-masks x: what T1-positional would see
    expect(oIndexMode(regs)).toBe(true);
    expect(oIndexMode(regs.slice(0, 2))).toBe(false);
  });
});

describe('generation cut: the T3 ledger on its own', () => {
  const env = (
    origin: string,
    p: number,
    ops: SyncOp[],
    version = 1,
  ): OpEnvelope => ({
    proto: MESH_PROTO_VERSION,
    instance: 'g0',
    policyVersion: 0,
    origin,
    writer: origin,
    version,
    hlc: { p, l: 0 },
    ops,
  });
  const set = (path: Key[], next: unknown, cites: Dot[] = []): SyncOp =>
    ({ kind: 'set', path, next, cites, epoch: 0 }) as SyncOp;
  const sib = (origin: string, p: number, value: unknown): SyncSibling => ({
    kind: 'set',
    origin,
    writer: origin,
    hlc: { p, l: 0 },
    epoch: 0,
    value,
  });
  it('a retained record passes; a missing or altered one fails; a cited or same-origin-replaced one is discharged', () => {
    const l = newLedger();
    lAck(l, env('A', 10, [set(['x'], 1)]));
    expect(
      lMissing(l, [{ path: ['x'], siblings: [sib('A', 10, 1)], water: {} }]),
    ).toEqual([]);
    expect(lMissing(l, [])).toHaveLength(1);
    expect(
      lMissing(l, [{ path: ['x'], siblings: [sib('A', 10, 2)], water: {} }]),
    ).toHaveLength(1);
    lAck(
      l,
      env('B', 20, [set(['x'], 'b', [{ origin: 'A', hlc: { p: 12, l: 0 } }])]),
    );
    expect(
      lMissing(l, [{ path: ['x'], siblings: [sib('B', 20, 'b')], water: {} }]),
    ).toEqual([]);
    lAck(l, env('B', 30, [set(['x'], 'b2')], 2)); // no cite: B's own newer write replaces B@20
    expect(
      lMissing(l, [{ path: ['x'], siblings: [sib('B', 30, 'b2')], water: {} }]),
    ).toEqual([]);
    lAck(l, env('C', 25, [set(['x'], 'c')])); // nothing cites C@25: it must be retained
    expect(
      lMissing(l, [{ path: ['x'], siblings: [sib('B', 30, 'b2')], water: {} }]),
    ).toHaveLength(1);
  });
  it('a cite acknowledged BEFORE the op it cites (P2P order) still supersedes it', () => {
    const l = newLedger();
    lAck(
      l,
      env('A', 20, [set(['x'], 'a', [{ origin: 'C', hlc: { p: 10, l: 0 } }])]),
    );
    lAck(l, env('C', 10, [set(['x'], 'c')]));
    expect(
      lMissing(l, [{ path: ['x'], siblings: [sib('A', 20, 'a')], water: {} }]),
    ).toEqual([]);
  });
  it('an acked cite must SUPPRESS — the cited sibling under its watermark or gone passes; live again fails; a cut moves the cites to the old marks', () => {
    const l = newLedger();
    lAck(l, env('A', 10, [{ ...set(['x'], 1), epoch: 5 } as SyncOp]));
    lAck(
      l,
      env('B', 20, [set(['x'], 2, [{ origin: 'A', hlc: { p: 10, l: 0 } }])]),
    );
    const a: SyncSibling = { ...sib('A', 10, 1), epoch: 5 };
    const marked = { A: { p: 10, l: 0 } };
    expect(
      lSuppress(l.marks, [
        { path: ['x'], siblings: [a, sib('B', 20, 2)], water: marked },
      ]),
    ).toEqual([]);
    expect(
      lSuppress(l.marks, [
        { path: ['x'], siblings: [sib('B', 20, 2)], water: {} },
      ]),
    ).toEqual([]);
    expect(
      lSuppress(l.marks, [
        { path: ['x'], siblings: [a, sib('B', 20, 2)], water: {} },
      ]),
    ).toHaveLength(1); // the watermark is lost: A@10 (epoch 5) is live again and wins
    expect(
      lMissing(l, [{ path: ['x'], siblings: [a, sib('B', 20, 2)], water: {} }]),
    ).toEqual([]); // retention alone passes it
    lCut(l, [{ path: ['x'], siblings: [sib('B', 20, 2)], water: {} }], false);
    expect(l.marks.size).toBe(0);
    expect(
      lSuppress(l.oldMarks, [{ path: ['x'], siblings: [a], water: {} }]),
    ).toHaveLength(1);
  });
  it('a cut discharges what D-a′ drops and nothing else; a minted seed discharges everything', () => {
    const l = newLedger();
    lAck(
      l,
      env('A', 10, [
        { kind: 'delete', path: ['k'], prev: undefined, cites: [], epoch: 0 },
      ]),
    );
    lAck(l, env('B', 11, [set(['y'], 1)]));
    const del: SyncSibling = {
      kind: 'delete',
      origin: 'A',
      writer: 'A',
      hlc: { p: 10, l: 0 },
      epoch: 0,
    };
    const src: RegisterCheckpoint[] = [
      { path: ['k'], siblings: [del], water: {} },
      { path: ['y'], siblings: [sib('B', 11, 1)], water: {} },
    ];
    lCut(l, src, false);
    expect(lMissing(l, [])).toEqual(['g0:B#1@["y"]: absent']);
    lCut(l, src, true);
    expect(lMissing(l, [])).toEqual([]);
  });
  it('an acked sibling present but HIDDEN with no justifying mark fails `lHidden` (retention and suppression pass it); a justifying mark passes; `lCut` refuses to discharge a hidden record as dropped', () => {
    const l = newLedger();
    lAck(l, env('A', 10, [set(['x'], 1)]));
    const a = sib('A', 10, 1);
    const hidden: RegisterCheckpoint[] = [
      { path: ['x'], siblings: [a], water: { A: { p: 10, l: 0 } } },
    ];
    expect(lHidden(l, [{ path: ['x'], siblings: [a], water: {} }])).toEqual([]);
    expect(lHidden(l, hidden)).toEqual([
      'g0:A#1@["x"]: acked effect hidden under water A@10.0, no acked cite requires it',
    ]);
    expect(lMissing(l, hidden)).toEqual([]); // the r7 checks pass it
    expect(lSuppress(l.marks, hidden)).toEqual([]);
    expect(lSuppress(l.oldMarks, hidden)).toEqual([]);
    expect(lHidden(l, [])).toEqual([]); // absent is `lMissing`'s verdict, not this one
    // the mark clause on its own (in the driver `lAck` also discharges such a record as superseded)
    const marked = newLedger();
    lAck(marked, env('A', 10, [set(['x'], 1)]));
    marked.marks.set(oPathKey(['x']), new Map([['A', { p: 10, l: 0 }]]));
    expect(lHidden(marked, hidden)).toEqual([]);
    // and as the driver reaches it: B's acked write cites A ⇒ A superseded, its watermark justified
    const cited = newLedger();
    lAck(cited, env('A', 10, [set(['x'], 1)]));
    lAck(
      cited,
      env('B', 20, [set(['x'], 2, [{ origin: 'A', hlc: { p: 10, l: 0 } }])]),
    );
    expect(
      lHidden(cited, [{ ...hidden[0], siblings: [a, sib('B', 20, 2)] }]),
    ).toEqual([]);
    // the cut: x is set-free-live (nothing live) ⇒ D-a′ drops it; the r7 cut discharged A's record
    const r7 = structuredClone(l);
    expect(lCut(r7, hidden, false, true)).toEqual([]);
    expect(r7.recs[0].done).toBe('dropped');
    expect(lMissing(r7, [])).toEqual([]); // the seed omits x and nothing fails: the gap
    expect(lCut(l, hidden, false)).toEqual([
      'not discharged as dropped: g0:A#1@["x"]: acked effect hidden under water A@10.0, no acked cite requires it',
    ]);
    expect(l.recs[0].done).toBeUndefined();
    expect(lMissing(l, [])).toEqual(['g0:A#1@["x"]: absent']); // and the seed's loss is named
  });
  it('`lCut` refuses to discharge a record whose sibling is ABSENT or ALTERED in the cut source (the hidden check alone passes both; the r7 cut discharged them)', () => {
    const mk = () => {
      const l = newLedger();
      lAck(l, env('A', 10, [set(['x'], 1)]));
      return l;
    };
    const absent: RegisterCheckpoint[] = [];
    const altered: RegisterCheckpoint[] = [
      {
        path: ['x'],
        siblings: [
          {
            kind: 'delete',
            origin: 'A',
            writer: 'A',
            hlc: { p: 10, l: 0 },
            epoch: 0,
          },
        ],
        water: {},
      }, // A's acked `set x=1` became a delete at the same dot
    ];
    expect(oKept(altered).has(oPathKey(['x']))).toBe(false); // a lone delete: D-a′ would drop x
    for (const [src, why] of [
      [absent, 'absent'],
      [altered, 'holds '],
    ] as const) {
      expect(lHidden(mk(), src)).toEqual([]); // not hidden: the hidden check alone would discharge it
      const r7 = mk();
      expect(lCut(r7, src, false, true)).toEqual([]);
      expect(r7.recs[0].done).toBe('dropped'); // the gap the retention check closes
      const l = mk();
      const refused = lCut(l, src, false);
      expect(refused).toHaveLength(1);
      expect(refused[0]).toContain(
        `not discharged as dropped: g0:A#1@["x"]: ${why}`,
      );
      expect(l.recs[0].done).toBeUndefined();
      expect(lMissing(l, [])).toEqual(['g0:A#1@["x"]: absent']); // still named after the cut
    }
    // a retained record is still discharged when D-a′ drops its register (no over-refusal)
    const del = newLedger();
    lAck(
      del,
      env('A', 10, [
        { kind: 'delete', path: ['k'], prev: undefined, cites: [], epoch: 0 },
      ]),
    );
    const k: SyncSibling = {
      kind: 'delete',
      origin: 'A',
      writer: 'A',
      hlc: { p: 10, l: 0 },
      epoch: 0,
    };
    expect(
      lCut(del, [{ path: ['k'], siblings: [k], water: {} }], false),
    ).toEqual([]);
    expect(del.recs[0].done).toBe('dropped');
  });
});

describe('generation cut: properties, a short daily sample', () => {
  // the full sweeps, 600 seeds each, are in generation-cut.model.nightly.spec.ts
  it('the base configuration over 30 seeds keeps every asserted class clean', () => {
    clean(sweep('base, daily sample', {}, 30, STEPS), ...ALL);
  }, 300_000);
  // the four seeds where a replay cites a peer's write from before the cut that the room never admitted
  it.each([78, 374, 508, 574])(
    'a cite of a write the room never admitted is refused, and nothing else breaks (seed %i)',
    (seed) => {
      const open = (c: string) => !PEER_CHANNEL.includes(c) && !FINDINGS.has(c);
      const w = run(seed, STEPS, { citePeer: true }, open);
      expect([...w.violations].filter(([c]) => open(c))).toEqual([]);
    },
    60_000,
  );
});

describe('generation cut: pinned — authority and replay (Q1–Q4)', () => {
  it('Q1: the epoch carry AGREES with U (retained epoch 5); a clear-only register schedule still splits U and C (dropped with its baseline)', () => {
    const a = W({}, owner);
    for (let i = 0; i < 5; i++)
      copyTo(a, committed(a, 'A', setOp(['x'], i), { bump: true }), 'B');
    cut(a, 'reaper', 'replay');
    expect(a.relay.c.maxEpoch(['x'])).toBe(5);
    const carry = author(a, 'B', setOp(['x'], 'b')) as TailEntry;
    expect(toRelay(a, carry.env)).toBe('generation');
    learn(a, R(a, 'B'));
    replayAll(a, 'B');
    expect(lastTail(a, 'B').env.ops[0].epoch).toBe(5);
    expect(flush(a, 'B')).toEqual(['admitted']);
    okWorld(a);
    const build = (): World => {
      const w = W({}, owner);
      for (let i = 0; i < 5; i++)
        copyTo(w, committed(w, 'A', setOp(['x'], i), { bump: true }), 'B', 'C');
      committed(w, 'B', clearOp(['x']), { lower: atEpoch(0) });
      return w;
    };
    const u = build();
    const c = build();
    author(c, 'C', setOp(['x'], 'c'));
    cut(c, 'reaper', 'replay');
    expect(u.relay.c.maxEpoch(['x'])).toBe(5);
    expect(c.relay.c.maxEpoch(['x'])).toBe(0);
    const raw: OpEnvelope = {
      proto: MESH_PROTO_VERSION,
      instance: 'g0',
      policyVersion: 0,
      origin: 'Z',
      writer: 'Z',
      version: 1,
      hlc: { p: 500, l: 0 },
      ops: [{ kind: 'set', path: ['x'], next: 1, cites: [], epoch: 5 }],
    };
    expect(toRelay(u, raw)).toBe('admitted');
    expect(toRelay(c, { ...raw, instance: c.relay.instance })).toBe(
      'epoch-bump',
    ); // the old U≡C theorem fails
    learn(c, R(c, 'C'));
    replayAll(c, 'C');
    expect(R(c, 'C').unresolved.map((x) => x.cause)).toEqual(['uncovered']);
  });

  it('Q2: a writer that saw N supersedes it; one that did not is ordinary concurrency — the uncut twin agrees', () => {
    const a = W();
    copyTo(a, committed(a, 'B', setOp(['x'], 'n')), 'A');
    author(a, 'A', setOp(['x'], 't'));
    cut(a, 'reaper', 'replay');
    learn(a, R(a, 'A'));
    replayAll(a, 'A');
    expect(flush(a, 'A')).toEqual(['admitted']);
    expect(relayValue(a, ['x'])).toBe('t');
    okWorld(a);
    const schedule = (withCut: boolean): unknown => {
      const w = W();
      committed(w, 'B', setOp(['x'], 'n'));
      author(w, 'A', setOp(['x'], 't'));
      if (withCut) {
        cut(w, 'reaper', 'replay');
        learn(w, R(w, 'A'));
        replayAll(w, 'A');
      }
      expect(flush(w, 'A')).toEqual(['admitted']);
      okWorld(w);
      return relayValue(w, ['x']);
    };
    expect(schedule(true)).toBe(schedule(false));
  });

  it('Q3: two cuts offline — receipts trim the acked write; without them the verbatim resend is admitted TWICE', () => {
    const schedule = (variant: Variant, replace: 'set' | 'delete'): World => {
      const w = W(variant);
      copyTo(w, committed(w, 'A', setOp(['x'], 't')), 'B');
      committed(w, 'B', replace === 'set' ? setOp(['x'], 'n') : delOp(['x']));
      cut(w, 'reaper', 'replay');
      cut(w, 'reaper', 'replay');
      learn(w, R(w, 'A'));
      replayAll(w, 'A');
      flush(w, 'A');
      sync(w);
      observe(w);
      return w;
    };
    const ok = schedule({}, 'set');
    expect(outcome(ok, 'A:1')).toEqual({
      admitted: 1,
      conflicts: 0,
      discarded: 0,
      trimmed: 1,
    });
    expect(Object.fromEntries(ok.violations)).toEqual({});
    expect(
      schedule({ noReceipts: true }, 'set').violations.get('T3-double'),
    ).toMatch(/intent A:1 admitted twice/);
    const del = schedule({ noReceipts: true }, 'delete');
    expect(relayValue(del, ['x'])).toBe('t'); // the delete is undone by a write already applied once
  });

  it('Q4(i): an owner bump replays verbatim at 6 over the retained 5; Q4(iii): a former carry replays at 5, admitted', () => {
    const w = W({}, owner);
    for (let i = 0; i < 5; i++)
      copyTo(w, committed(w, 'A', setOp(['x'], i), { bump: true }), 'B');
    author(w, 'A', setOp(['x'], 'six'), { bump: true });
    author(w, 'B', setOp(['y'], 'b'));
    cut(w, 'reaper', 'replay');
    learn(w, R(w, 'A'));
    replayAll(w, 'A');
    expect(lastTail(w, 'A').env.ops[0].epoch).toBe(6);
    expect(flush(w, 'A')).toEqual(['admitted']);
    expect(w.relay.c.maxEpoch(['x'])).toBe(6);
    const v = W({}, owner);
    for (let i = 0; i < 5; i++)
      copyTo(v, committed(v, 'A', setOp(['x'], i), { bump: true }), 'B');
    author(v, 'B', setOp(['x'], 'b'));
    cut(v, 'reaper', 'replay');
    learn(v, R(v, 'B'));
    replayAll(v, 'B');
    expect(lastTail(v, 'B').env.ops[0].epoch).toBe(5);
    expect(flush(v, 'B')).toEqual(['admitted']);
    okWorld(w);
    okWorld(v);
  });

  it('Q4(ii): resurrect-a-folded-delete ⇒ CONFLICT (the cited dot was folded away)', () => {
    const w = W();
    copyTo(w, committed(w, 'A', setOp(['x'], 1)), 'B');
    author(w, 'A', setOp(['x'], 2));
    committed(w, 'B', delOp(['x']));
    cut(w, 'reaper', 'replay');
    learn(w, R(w, 'A'));
    replayAll(w, 'A');
    expect(R(w, 'A').unresolved.length).toBe(1);
    okWorld(w);
  });

  it('D3″: a carry covered by EXTENT replays at 5 and is ADMITTED; n16 (no baselines) ⇒ the relay refuses it ⇒ Conflict', () => {
    for (const noSeedBaselines of [false, true]) {
      const w = W({ noSeedBaselines }, owner);
      for (let i = 0; i < 5; i++)
        copyTo(w, committed(w, 'A', setOp(['x'], i), { bump: true }), 'C');
      author(w, 'C', setOp(['x'], 'c'));
      committed(w, 'A', setOp(['x'], 'again'), { lower: atEpoch(0) });
      const g = cut(w, 'reaper', 'replay');
      learn(w, R(w, 'C'));
      replayAll(w, 'C');
      expect(R(w, 'C').unresolved).toEqual([]);
      if (!noSeedBaselines) {
        expect(
          g.seed.find((r) => pathKey(r.path) === pathKey(['x']))?.epoch,
        ).toBe(5);
        expect(flush(w, 'C')).toEqual(['admitted']);
        okWorld(w);
      } else {
        expect(flush(w, 'C')).toEqual(['epoch-bump']);
        expect(R(w, 'C').unresolved.map((x) => x.cause)).toEqual([
          'refused-epoch',
        ]); // D-b: the refusal lands in Conflict
        expect(w.violations.get('T1')).toMatch(/baseline 0 vs 5/);
      }
    }
  });
});

describe('generation cut: pinned — the seed and T1 (D-a′, domain)', () => {
  it('a delete masking a key of an ancestor value is KEPT ⇒ T1 exact; n12 resurrects it', () => {
    for (const dropEffectTombstones of [false, true]) {
      const w = W({ dropEffectTombstones });
      committed(w, 'A', delOp(['d', 'e', 'f']));
      const g = cut(w, 'reaper', 'replay');
      if (!dropEffectTombstones) {
        expect(
          g.seed.some((r) => pathKey(r.path) === pathKey(['d', 'e', 'f'])),
        ).toBe(true);
        expect(droppableTombstones(w.relay.c)).toBe(0);
        okWorld(w);
      } else {
        expect(materializeRegs(g.seed)).toEqual(INITIAL);
        expect(w.violations.get('T1')).toMatch(/d\.e\.f must be kept/);
        expect(w.violations.get('T1-diff')).toBeDefined();
      }
    }
  });

  it('D-a′, residue: a container re-set clears the kept tombstone, settle collects it, the next cut DROPS the clear-only register; n29 (literal D-a) keeps one register per contained path that never cleans', () => {
    const atDEF = (g: Gen): RegisterCheckpoint | undefined =>
      g.seed.find((r) => pathKey(r.path) === pathKey(['d', 'e', 'f']));
    for (const clearMasks of [false, true]) {
      const w = W({ clearMasks });
      committed(w, 'A', delOp(['d', 'e', 'f']));
      cut(w, 'reaper', 'replay');
      learn(w, R(w, 'A'));
      learn(w, R(w, 'B'));
      const reset = committed(w, 'B', setOp(['d', 'e'], {}));
      expect(
        reset.env.ops
          .find((op) => pathKey(op.path) === pathKey(['d', 'e', 'f']))
          ?.cites?.map((c) => c.origin),
      ).toEqual(['A']);
      committed(w, 'A', setOp(['a'], 1));
      w.relay.c.settle(w.relay.admission.settled);
      expect(
        w.relay.c
          .checkpoint()
          .some((r) => r.siblings.some((x) => x.kind === 'delete')),
      ).toBe(false);
      const g = cut(w, 'reaper', 'replay');
      // the root's migration document still contains d.e.f, so a clear-only register there is
      // "effect-bearing" by the literal clause, though a clear abstains under every fold in the domain
      expect(!!atDEF(g)).toBe(clearMasks);
      if (!clearMasks) {
        okWorld(w);
        continue;
      }
      expect(w.violations.get('T1')).toMatch(
        /\["d","e","f"\] kept but droppable/,
      );
      // the residue never cleans: quiet cuts keep it, and a second container re-set only replaces
      // the clear with a newer clear (one register per contained path, for as long as the root holds it)
      for (let i = 0; i < 3; i++)
        expect(!!atDEF(cut(w, 'reaper', 'replay'))).toBe(true);
      learn(w, R(w, 'A'));
      learn(w, R(w, 'B'));
      committed(w, 'B', setOp(['d', 'e'], {}));
      committed(w, 'A', setOp(['a'], 2));
      w.relay.c.settle(w.relay.admission.settled);
      const last = atDEF(cut(w, 'reaper', 'replay'));
      expect(last?.siblings.map((x) => [x.kind, x.origin])).toEqual([
        ['clear', 'B'],
      ]);
    }
  });

  it('D-a (a static counterexample): ancestor sets {} (default winner) and {k:1} + child delete k — the winner-based rule drops it and the custom fold resurrects k; D-a′ keeps it', () => {
    for (const materializerKeep of [false, true]) {
      const w = W({ materializerKeep });
      committed(w, 'A', setOp(['k'], { k: 1 })); // the default-fold LOSER (lower stamp)
      committed(w, 'B', setOp(['k'], {})); // concurrent: the default-fold WINNER
      copyTo(w, author(w, 'C', delOp(['k', 'k'])) as TailEntry, 'A');
      flush(w, 'C');
      expect(
        lookup(materializeRegs(w.relay.c.checkpoint(), 'custom'), ['k']),
      ).toEqual({
        found: true,
        value: {},
      });
      const g = cut(w, 'reaper', 'replay');
      const kept = g.seed.some((r) => pathKey(r.path) === pathKey(['k', 'k']));
      if (!materializerKeep) {
        expect(kept).toBe(true);
        okWorld(w);
      } else {
        expect(kept).toBe(false);
        expect(materializeRegs(g.seed, 'custom')).toMatchObject({
          k: { k: 1 },
        }); // k resurrects under the custom fold
        expect(w.violations.get('T1-diff')).toMatch(/custom fold/);
        expect(w.violations.get('T1')).toMatch(/k\.k must be kept/);
      }
    }
  });

  it('D-a′: two concurrent deletes of a never-set key render under `preserve` as a conflict VALUE; the register is KEPT; n28 (literal D-a) drops it ⇒ T1-preserve', () => {
    for (const dropMultiLive of [false, true]) {
      const w = W({ dropMultiLive });
      committed(w, 'A', delOp(['k']));
      committed(w, 'B', delOp(['k'])); // concurrent: neither cites the other
      expect(
        lookup(materializeRegs(w.relay.c.checkpoint(), 'preserve'), ['k'])
          .found,
      ).toBe(true);
      expect(lookup(materializeRegs(w.relay.c.checkpoint()), ['k']).found).toBe(
        false,
      ); // default: absent
      const g = cut(w, 'reaper', 'replay');
      expect(g.seed.some((r) => pathKey(r.path) === pathKey(['k']))).toBe(
        !dropMultiLive,
      );
      if (!dropMultiLive) {
        expect(droppableTombstones(w.relay.c)).toBe(0); // not lone: never counted, never dropped
        okWorld(w);
      } else {
        expect(w.violations.get('T1-preserve')).toMatch(/preserve fold/);
        expect(w.violations.get('T1')).toMatch(/k must be kept/);
      }
    }
  });

  // T1 SCOPE: three static counterexamples, executed — each a DEMONSTRATION of the
  // declared residual (synthesizing folds), with structural T1 and every selecting fold exact.
  const matWith = (
    regs: readonly RegisterCheckpoint[],
    opts: Parameters<typeof createConvergingApply>[0],
  ) => {
    const f = createConvergingApply(opts);
    f.load(regs);
    return f.materialize();
  };
  const residualCut = (w: World): Gen => {
    const g = cut(w, 'reaper', 'replay');
    expect(oStructural(g.source, g.seed)).toEqual([]); // the seed conforms to D-a′ exactly
    for (const cfg of SELECTING_CFGS)
      expect(pcanon(materializeRegs(g.seed, cfg))).toBe(
        pcanon(materializeRegs(g.source, cfg)),
      );
    return g;
  };
  it('T1 RESIDUAL demo 1 (re-audit): a merge fold reading `prev` (merge = ancestor) synthesizes k.x; the dropped `delete k.x` un-masks it', () => {
    const w = W();
    committed(w, 'A', { kind: 'set', path: ['k'], next: {}, prev: { x: 1 } }); // the lower-ranked set
    committed(w, 'B', setOp(['k'], {})); // concurrent, same epoch, the winner
    committed(w, 'C', delOp(['k', 'x']));
    const merge = {
      policies: [{ path: ['k'], merge: (ancestor: unknown) => ancestor }],
    };
    expect(lookup(matWith(w.relay.c.checkpoint(), merge), ['k'])).toEqual({
      found: true,
      value: {},
    });
    const g = residualCut(w);
    expect(g.seed.some((r) => pathKey(r.path) === pathKey(['k', 'x']))).toBe(
      false,
    );
    expect(lookup(matWith(g.seed, merge), ['k'])).toEqual({
      found: true,
      value: { x: 1 },
    }); // un-masked
    okWorld(w);
  });

  it('T1 RESIDUAL demo 2 (re-audit): shipped `preserve` synthesizes `siblings` for two concurrent `{}` sets; the dropped `delete k.siblings` un-masks it', () => {
    const w = W();
    committed(w, 'A', setOp(['k'], {}));
    committed(w, 'B', setOp(['k'], {}));
    committed(w, 'C', delOp(['k', 'siblings']));
    expect(
      lookup(materializeRegs(w.relay.c.checkpoint(), 'preserve'), [
        'k',
        'siblings',
      ]).found,
    ).toBe(false);
    const g = residualCut(w);
    expect(
      lookup(materializeRegs(g.seed, 'preserve'), ['k', 'siblings']),
    ).toEqual({
      found: true,
      value: [{}, {}],
    }); // un-masked
    expect(w.violations.get('T1-residual')).toMatch(/preserve fold/);
    w.violations.delete('T1-residual'); // reported, never asserted: the rest of the world is clean
    okWorld(w);
  });

  it('T1 RESIDUAL demo 3 (re-audit): a custom fold turning a lone clear into a delete; the dropped clear-only register un-masks `a`', () => {
    const w = W();
    committed(w, 'A', clearOp(['a']));
    expect(
      lookup(materializeRegs(w.relay.c.checkpoint(), 'synth'), ['a']).found,
    ).toBe(false);
    expect(lookup(materializeRegs(w.relay.c.checkpoint()), ['a'])).toEqual({
      found: true,
      value: 0,
    });
    const g = residualCut(w);
    expect(g.seed.some((r) => pathKey(r.path) === pathKey(['a']))).toBe(false);
    expect(lookup(materializeRegs(g.seed, 'synth'), ['a'])).toEqual({
      found: true,
      value: 0,
    }); // un-masked
    expect(w.violations.get('T1-residual')).toMatch(/synth fold/);
    w.violations.delete('T1-residual');
    okWorld(w);
  });

  // T1 DOMAIN: two OUT-OF-DOMAIN demonstrations (labeled residual, like the synthesizing pins)
  it('OUT OF DOMAIN (Q5): an ABSTAINING root fold (the root register exists, its fold returns `clear`) — before the cut a lone `delete z.x` vivifies `{z:{}}`; D-a′ drops it (no contributing root value contains z.x) and after the cut the room is `undefined`', () => {
    const w = W();
    committed(w, 'A', delOp(['z', 'x']));
    const abstain = {
      folds: [{ path: [], fold: (() => ({ kind: 'clear' })) as FoldFn }],
    };
    expect(pcanon(matWith(w.relay.c.checkpoint(), abstain))).toBe(
      pcanon({ z: {} }),
    ); // vivified
    const g = residualCut(w); // the seed conforms to D-a′; every SELECTING fold (contributing root) is exact
    expect(g.seed.some((r) => pathKey(r.path) === pathKey(['z', 'x']))).toBe(
      false,
    );
    expect(g.seed.some((r) => !r.path.length)).toBe(true); // the root register is still there ...
    expect(matWith(g.seed, abstain)).toBeUndefined(); // ... but abstains: the vivified `{z:{}}` is gone
    okWorld(w);
  });

  it('positional demo (r9: PREMISE MOVED — positional merge is now IN the domain, proven path-closed; the index-mode register below the array stays out): `policies: []` merges concurrent array sets POSITIONALLY into a value no live sibling holds; the seed keeps the array register whole and the materialization is exact', () => {
    const anc = ['a', 'b'];
    const arr = (origin: string, p: number, value: unknown): SyncSibling => ({
      kind: 'set',
      origin,
      writer: origin,
      hlc: { p, l: 0 },
      epoch: 0,
      value,
      prev: anc,
    });
    const regs: RegisterCheckpoint[] = [
      {
        path: [],
        siblings: [rootSibling('g0', { p: 1, l: 0 }, { arr: anc })],
        water: {},
      },
      {
        path: ['arr'],
        siblings: [arr('A', 5, ['X', 'b']), arr('B', 6, ['a', 'Y'])],
        water: {},
      },
      // an INDEX-MODE register below the array path (never emitted under `arrays: 'unit'`)
      {
        path: ['arr', '1'],
        siblings: [
          {
            kind: 'clear',
            origin: 'C',
            writer: 'C',
            hlc: { p: 7, l: 0 },
            epoch: 0,
          },
        ],
        water: {},
      },
    ];
    const merged = lookup(materializeRegs(regs), ['arr']).value;
    expect(merged).toEqual(['X', 'Y']); // synthesized: equals neither live sibling value
    expect(
      [
        ['X', 'b'],
        ['a', 'Y'],
      ].some((v) => pcanon(v) === pcanon(merged)),
    ).toBe(false);
    const seed = reaperSeed(regs);
    expect(oStructural(regs, seed)).toEqual([]); // the array register is kept WHOLE (every live sibling)
    expect(pcanon(materializeRegs(seed))).toBe(pcanon(materializeRegs(regs)));
    expect(pcanon(materializeRegs(seed, 'positional'))).toBe(
      pcanon(materializeRegs(regs, 'positional')),
    );
    expect(oPositional(regs, 'policy')).toMatchObject({
      violations: [],
      synth: 1,
    }); // r9: closed
  });

  it('presence: a present-undefined value survives the cut and is distinguished from an absent key (JSON would hide it)', () => {
    const w = W();
    committed(w, 'A', setOp(['k'], { m: undefined }));
    const g = cut(w, 'reaper', 'replay');
    expect(pcanon(materializeRegs(g.seed))).toBe(
      pcanon(materializeRegs(g.source)),
    );
    expect(pcanon({ m: undefined })).not.toBe(pcanon({}));
    expect(JSON.stringify({ m: undefined })).toBe(JSON.stringify({})); // the hidden distinction
    okWorld(w);
  });

  it('path identity: the store keys a register by String(segment) — a numeric and a string segment are ONE register; the oracle uses the same identity', () => {
    const st = createRegisterStore();
    st.ingest({
      proto: MESH_PROTO_VERSION,
      instance: 'g0',
      policyVersion: 0,
      origin: 'A',
      writer: 'A',
      version: 1,
      hlc: { p: 10, l: 0 },
      ops: [{ kind: 'set', path: ['1'], next: 1, cites: [], epoch: 0 }],
    });
    expect(st.covers([1], { origin: 'A', hlc: { p: 10, l: 0 } })).toBe(true);
    expect(oPathKey([1])).toBe(oPathKey(['1']));
  });

  it('PATH ENCODING precondition: the store joins String(segment) with the unit separator — the real validateEnvelope rejects a separator in a segment, a duplicate path, and (S2) an empty segment, whose register would collide with the root', () => {
    const env = (path: Key[], extra: Key[][] = []): OpEnvelope => ({
      proto: MESH_PROTO_VERSION,
      instance: 'g0',
      policyVersion: 0,
      origin: 'A',
      writer: 'A',
      version: 1,
      hlc: { p: 10, l: 0 },
      ops: [path, ...extra].map((p) => ({
        kind: 'set',
        path: p,
        next: 1,
        cites: [],
        epoch: 0,
      })),
    });
    expect(validateEnvelope(env(['a\u001fb']))).toBe('path-control'); // would collide with ['a', 'b']
    expect(validateEnvelope(env(['b'], [['b']]))).toBe('dup-path');
    expect(validateEnvelope(env(['']))).toBe('path-empty'); // rejected since S2, because ...
    const st = createRegisterStore();
    st.load([
      {
        path: [],
        siblings: [rootSibling('g0', { p: 1, l: 0 }, INITIAL)],
        water: {},
      },
    ]);
    st.ingest(env(['']));
    expect(st.checkpoint().length).toBe(1); // ... the store would land it IN the root register
    expect(
      st
        .siblings([])
        .map((s) => s.origin)
        .sort(),
    ).toEqual(['A', 'g0']);
  });

  it('the live-descendant clause is never T1-load-bearing under D-a′; it keeps the tombstone CITABLE so a re-create over a hidden edit applies', () => {
    for (const noDescendantRule of [false, true]) {
      const w = W({ noDescendantRule });
      committed(w, 'A', setOp(['k', 'c'], 1));
      const del = committed(w, 'B', delOp(['k']));
      copyTo(w, del, 'C');
      author(w, 'C', setOp(['k'], {}));
      cut(w, 'reaper', 'replay');
      expect(w.violations.get('T1-diff')).toBeUndefined();
      learn(w, R(w, 'C'));
      replayAll(w, 'C');
      flush(w, 'C');
      if (!noDescendantRule) {
        expect(R(w, 'C').unresolved).toEqual([]);
        expect(relayValue(w, ['k'])).toEqual({ c: 1 });
        okWorld(w);
      } else {
        expect(R(w, 'C').unresolved.length).toBe(1);
        expect(w.violations.get('T1')).toMatch(/k must be kept/);
      }
    }
  });

  it('in a ROOTLESS room (remains open; S2 verifies real rooms hold a root) a delete under an absent parent vivifies `{b:{}}`; the seed cannot', () => {
    const w = W({}, undefined, true);
    committed(w, 'A', delOp(['b', 'c']));
    expect(materializeRegs(w.relay.c.checkpoint())).toEqual({ b: {} });
    cut(w, 'reaper', 'replay');
    expect(w.violations.get('T1-diff')).toMatch(
      /default fold\): source \{"b":\{\}\} vs seed U/,
    );
  });
});

describe('generation cut: pinned — budget (Q5)', () => {
  it('Q5: continuous deletes of fresh keys vs the hard budget — within budget, cuts keep coming; document-key deletes never count', () => {
    const w = W();
    for (let round = 0; round < 60; round++) {
      const t = author(w, 'A', delOp([`k${round % 7}`]));
      if (t && toRelay(w, t.env) === 'generation') {
        learn(w, R(w, 'A'));
        replayAll(w, 'A');
        flush(w, 'A');
      }
      enforceBudget(w, 2);
      expect(droppableTombstones(w.relay.c)).toBeLessThanOrEqual(2);
    }
    expect(w.n['budgetCuts'] ?? 0).toBeGreaterThanOrEqual(15);
    okWorld(w);
    const doc = W();
    for (const p of [['a'], ['b', 'c'], ['d', 'e', 'f']] as Key[][])
      committed(doc, 'A', delOp(p));
    enforceBudget(doc, 0);
    expect(doc.n['budgetCuts'] ?? 0).toBe(0);
    expect(loneTombstones(doc.relay.c).length).toBe(3);
  });

  it('tombstones kept by the live-descendant clause are not counted ⇒ no storm; n17 (the old metric) storms', () => {
    for (const countAllLone of [false, true]) {
      const w = W({ countAllLone });
      committed(w, 'A', setOp(['b', 'c'], 1));
      committed(w, 'A', setOp(['d', 'e'], 1));
      committed(w, 'B', delOp(['b']));
      committed(w, 'B', delOp(['d']));
      for (let i = 0; i < 3; i++) enforceBudget(w, 1);
      if (!countAllLone) {
        expect(w.n['budgetCuts'] ?? 0).toBe(0);
        okWorld(w);
      } else expect(w.n['budgetCuts']).toBe(3);
    }
  });
});

describe('generation cut: pinned — N8 (r9)', () => {
  it('N8: a container `set` over a path holding a lone descendant tombstone — root `{d:{}}` (minted), `delete d.e` (droppable), a writer that never saw it sets `d = {e:1}` (no expansion clear reaches d.e) ⇒ the delete is now contained and the MAINTAINED count reclassifies the descendant (1 → 0), equal to the full scan', () => {
    const w = W();
    committed(w, 'A', setOp(['d'], {}));
    cut(w, 'migration', 'discard');
    learn(w, R(w, 'A'));
    learn(w, R(w, 'B')); // B installs the minted root before the delete exists
    expect(lookup(relayValue(w, []), ['d'])).toEqual({
      found: true,
      value: {},
    });
    committed(w, 'A', delOp(['d', 'e']));
    expect(droppableTombstones(w.relay.c)).toBe(1);
    expect(droppableTombstonesScan(w.relay.c)).toBe(1);
    const t = committed(w, 'B', setOp(['d'], { e: 1 }));
    expect(t.env.ops.map((op) => op.path)).toEqual([['d']]); // no clear of d.e: B never saw it
    expect(w.relay.c.siblings(['d', 'e']).map((s) => s.kind)).toEqual([
      'delete',
    ]); // still live ...
    expect(droppableTombstonesScan(w.relay.c)).toBe(0); // ... and contained by d's live set
    expect(droppableTombstones(w.relay.c)).toBe(0); // the real counter reclassified the descendant
    expect(relayValue(w, ['d'])).toEqual({}); // the kept delete masks e
    okWorld(w);
  });
});

describe('generation cut: pinned — covers (D-f)', () => {
  it('the frozen extent covers a seed dot the generation superseded AND collected; n14 without it is GC-sensitive', () => {
    for (const noExtent of [false, true]) {
      const w = W({ noExtent });
      copyTo(w, committed(w, 'A', setOp(['x'], 1)), 'C');
      author(w, 'C', setOp(['x'], 'c'));
      cut(w, 'reaper', 'replay');
      learn(w, R(w, 'B'));
      // B's FRESH write citing the seed dot passes the same gate — which, without the extent,
      // refuses it too (premise moved in r6: the supersession is then never admitted)
      const tb = author(w, 'B', setOp(['x'], 'b')) as TailEntry;
      expect(toRelay(w, tb.env)).toBe(
        noExtent ? 'unknown-citation' : 'admitted',
      );
      learn(w, R(w, 'A'));
      committed(w, 'A', setOp(['y'], 1));
      w.relay.c.settle(w.relay.admission.settled);
      learn(w, R(w, 'C'));
      replayAll(w, 'C');
      sync(w);
      observe(w);
      if (!noExtent) {
        expect(R(w, 'C').unresolved.length).toBe(0);
        expect(Object.fromEntries(w.violations)).toEqual({});
      } else
        expect(w.violations.get('T2a-gc')).toMatch(
          /procedure conflict, oracle apply/,
        );
    }
  });

  it('client record: the pre-check after a RELOAD reads the extent from the client record ALONE; n33 (record without the generation fields) ⇒ the extent replay conflicts (T2a-gc) — r9 (premise moved): with the persisting replica; the NO-PERSIST replica replays only after a welcome re-installs the fields, so n33 cannot bite there', () => {
    for (const persistRegisters of [true, false])
      for (const recordNoGen of [false, true]) {
        const w = W({ recordNoGen, persistRegisters });
        copyTo(w, committed(w, 'A', setOp(['x'], 1)), 'C');
        author(w, 'C', setOp(['x'], 'c'));
        cut(w, 'reaper', 'replay');
        learn(w, R(w, 'B'));
        committed(w, 'B', setOp(['x'], 'b'));
        learn(w, R(w, 'A'));
        committed(w, 'A', setOp(['y'], 1));
        w.relay.c.settle(w.relay.admission.settled);
        learn(w, R(w, 'C')); // installed: the record now holds g1's extent
        sync(w);
        reload(w, R(w, 'C')); // a crash before the replay: memory gone, the record is all there is
        expect(R(w, 'C').rebase?.remaining.length).toBe(1);
        replayAll(w, 'C');
        if (!persistRegisters) {
          expect(R(w, 'C').rebase?.remaining.length).toBe(1); // waits for the install
          learn(w, R(w, 'C'));
          replayAll(w, 'C');
        }
        sync(w);
        observe(w);
        if (!recordNoGen || !persistRegisters) {
          expect(R(w, 'C').unresolved).toEqual([]);
          expect(Object.fromEntries(w.violations)).toEqual({});
        } else
          expect(w.violations.get('T2a-gc')).toMatch(
            /procedure conflict, oracle apply/,
          );
      }
  });

  it('under D-f: a dropped old dot is PRE-CUT ⇒ only the extent answers ⇒ conflict, with or without the floor (n11′ bites only on new-generation dots)', () => {
    for (const unflooredExempt of [false, true]) {
      const w = W({ unflooredExempt });
      copyTo(w, committed(w, 'A', setOp(['x'], 1)), 'B', 'C');
      committed(w, 'B', setOp(['x'], 'b'));
      author(w, 'C', setOp(['x'], 'c'));
      cut(w, 'reaper', 'replay');
      learn(w, R(w, 'A'));
      committed(w, 'A', setOp(['y'], 1));
      learn(w, R(w, 'C'));
      replayAll(w, 'C');
      sync(w);
      observe(w);
      expect(R(w, 'C').unresolved.length).toBe(1);
      expect(Object.fromEntries(w.violations)).toEqual({});
    }
  });

  it('under D-f (r3.1): a pre-cut dot covered only by a NEWER same-origin sibling of the generation conflicts, collected or not', () => {
    for (const settle of [false, true]) {
      const w = W();
      copyTo(w, committed(w, 'C', setOp(['x'], 'c1')), 'A', 'B');
      committed(w, 'A', setOp(['x'], 'a1'));
      author(w, 'B', setOp(['x'], 'b'));
      cut(w, 'reaper', 'replay');
      learn(w, R(w, 'C'));
      committed(w, 'C', setOp(['x'], 'c2'));
      learn(w, R(w, 'A'));
      committed(w, 'A', setOp(['x'], 'a2'));
      if (settle) w.relay.c.settle(w.relay.admission.settled);
      learn(w, R(w, 'B'));
      replayAll(w, 'B');
      expect(R(w, 'B').unresolved.length).toBe(1);
      okWorld(w);
    }
  });

  it('D-f KILLED boundary (first stamp of the generation) is ORDER-DEPENDENT: a replayed refused hole lowers the first stamp and a dropped dot covered by a newer sibling APPLIES; without the hole it conflicts; the specified preCutMax conflicts both ways', () => {
    const schedule = (
      firstStampBoundary: boolean,
      withHole: boolean,
    ): World => {
      const w = W(
        { firstStampBoundary, ignoreDrop: true, citePeer: true },
        owner,
      ); // a lost refusal reply keeps the hole in C's outbox; r7: C's carry of A's PEER-held bump needs n42
      const a1 = author(w, 'A', setOp(['x'], 1), { bump: true }) as TailEntry;
      copyTo(w, a1, 'C');
      if (withHole)
        expect(
          toRelay(w, (author(w, 'C', setOp(['x'], 'c1')) as TailEntry).env),
        ).toBe('epoch-bump'); // C1: the hole
      expect(toRelay(w, a1.env)).toBe('admitted');
      const c2 = committed(w, 'C', setOp(['y'], 'c2'));
      copyTo(w, c2, 'A', 'B');
      committed(w, 'B', setOp(['y'], 'b1')); // supersedes C2: dropped at the cut
      author(w, 'A', setOp(['y'], 'a2')); // A's pending write cites C2
      cut(w, 'reaper', 'replay');
      learn(w, R(w, 'C'));
      replayAll(w, 'C'); // C1 (if any) replays verbatim and is admitted: first[C] = C1 < C2
      flush(w, 'C');
      committed(w, 'C', setOp(['y'], 'c3')); // C's newer sibling at y
      learn(w, R(w, 'A'));
      replayAll(w, 'A');
      sync(w);
      observe(w);
      return w;
    };
    expect(R(schedule(true, true), 'A').unresolved.length).toBe(0); // killed boundary, hole first: applies (unsound)
    expect(schedule(true, true).violations.get('T2a')).toMatch(
      /procedure apply, oracle conflict/,
    );
    expect(R(schedule(true, false), 'A').unresolved.length).toBe(1); // killed boundary, no hole: conflicts
    expect(R(schedule(false, true), 'A').unresolved.length).toBe(1); // specified: conflicts
    expect(R(schedule(false, false), 'A').unresolved.length).toBe(1);
  });

  it('ACCEPTED RESIDUAL — D-f conservative residual: a replayed hole op is admitted in the new generation, yet a later cite of it is judged by the seed extent ⇒ false conflict (surfaced) — and a fresh write citing it trips D6-residual', () => {
    const w = W({ ignoreDrop: true, citePeer: true }, owner); // r7: the hole is an n42 carry of a peer-held bump
    const a1 = author(w, 'A', setOp(['x'], 1), { bump: true }) as TailEntry;
    copyTo(w, a1, 'C');
    const c1 = author(w, 'C', setOp(['x'], 'c1')) as TailEntry;
    expect(toRelay(w, c1.env)).toBe('epoch-bump');
    copyTo(w, c1, 'B');
    author(w, 'B', setOp(['x'], 'b')); // B's pending write cites C1
    expect(toRelay(w, a1.env)).toBe('admitted');
    committed(w, 'C', setOp(['y'], 'c2')); // preCutMax[C] = C2 > C1
    cut(w, 'reaper', 'replay');
    learn(w, R(w, 'C'));
    replayAll(w, 'C');
    expect(flush(w, 'C')).toEqual(['admitted']); // C1 is now in this generation
    learn(w, R(w, 'B'));
    replayAll(w, 'B');
    expect(R(w, 'B').unresolved.map((x) => x.cause)).toEqual(['uncovered']); // the residual: a false conflict
    learn(w, R(w, 'A')); // A's welcome holds C1
    author(w, 'A', setOp(['x'], 'a')); // a FRESH write citing C1 (live in A's view)
    expect(w.violations.get('D6-residual')).toMatch(
      /fresh .* uncovered cite C@/,
    );
  });

  it('receipts are exact RANGES — a hole whose refusal reply was lost is kept; the by-maximum reading LOSES it', () => {
    for (const trimByMax of [false, true]) {
      const w = W({ trimByMax, ignoreDrop: true, citePeer: true }, owner); // r7: the hole via n42
      const bump = author(w, 'A', setOp(['x'], 1), { bump: true }) as TailEntry;
      copyTo(w, bump, 'C');
      const c1 = author(w, 'C', setOp(['x'], 'c')) as TailEntry;
      expect(toRelay(w, c1.env)).toBe('epoch-bump');
      committed(w, 'C', setOp(['y'], 2));
      cut(w, 'reaper', 'replay');
      learn(w, R(w, 'C'));
      expect(w.n['holesBelowThrough']).toBe(1);
      if (!trimByMax) expect(outcome(w, c1.intent.id).trimmed).toBe(0);
      else {
        expect(outcome(w, c1.intent.id)).toMatchObject({
          admitted: 0,
          trimmed: 1,
        });
        expect(w.violations.get('D7-hole')).toMatch(/g0:C#1 .* LOST/);
      }
    }
  });

  it('obligation (i): settled never bridges a hole — bridging lets a skipped (conflicted) version be exempt (n15)', () => {
    for (const bridgeHoles of [false, true]) {
      const w = W({ bridgeHoles, citePeer: true }); // r7: C builds on A#2 by PEER copy only under n42
      copyTo(w, committed(w, 'B', setOp(['z'], 1)), 'A');
      copyTo(w, committed(w, 'B', delOp(['z'])), 'A');
      author(w, 'A', setOp(['y'], 5));
      const a2 = author(w, 'A', setOp(['z'], 'again')) as TailEntry; // cites the tombstone ⇒ conflict
      author(w, 'A', setOp(['q'], 7));
      copyTo(w, a2, 'C');
      author(w, 'C', setOp(['z'], 'c')); // builds on A#2 by peer copy
      cut(w, 'reaper', 'replay');
      learn(w, R(w, 'A'));
      replayAll(w, 'A');
      expect(flush(w, 'A')).toEqual(['admitted', 'admitted']);
      learn(w, R(w, 'C'));
      replayAll(w, 'C');
      sync(w);
      observe(w);
      if (!bridgeHoles) {
        expect(R(w, 'C').unresolved.length).toBe(1);
        expect(beyondPeer(w)).toEqual({}); // n42 channel: only the discipline breach itself (`stamp-discipline`)
        expect(w.violations.get('stamp-discipline')).toBeDefined();
      } else
        expect(w.violations.get('T2a')).toMatch(
          /procedure apply, oracle conflict/,
        );
    }
  });

  it('obligation (ii): recovery persists the extent and the floors, SEPARATELY observable (n13a, n13b)', () => {
    for (const v of [
      {},
      { checkpointNoExtent: true },
      { checkpointNoFloors: true },
    ] as Variant[]) {
      const w = W(v);
      committed(w, 'A', setOp(['x'], 1));
      cut(w, 'reaper', 'replay');
      learn(w, R(w, 'A'));
      committed(w, 'A', setOp(['y'], 2));
      relayCheckpoint(w);
      w.recovered = relayRecover(w, () => 0.9);
      sync(w);
      observe(w);
      if (v.checkpointNoExtent)
        expect(w.violations.get('recovery')).toMatch(/seed extent|admission/);
      else if (v.checkpointNoFloors)
        expect(w.violations.get('recovery')).toMatch(/floors|admission/);
      else expect(Object.fromEntries(w.violations)).toEqual({});
    }
  });
});

describe('generation cut: pinned — protocol (Q6, D10, kill target)', () => {
  it('Q6: a relay crash after the cut recovers whole from the pre-cut OR the post-cut checkpoint and becomes THE relay; a mix refuses to boot', () => {
    for (const when of ['pre', 'post'] as const) {
      const w = W();
      committed(w, 'A', setOp(['x'], 1));
      committed(w, 'B', setOp(['y'], 2));
      if (when === 'pre') relayCheckpoint(w);
      author(w, 'A', setOp(['x'], 'pending'));
      cut(w, 'reaper', 'replay');
      if (when === 'post') relayCheckpoint(w);
      const before = pcanon(materializeRegs(w.relay.c.checkpoint()));
      relayCrash(w, () => 0.9);
      expect(w.relay.instance).toBe('g1');
      expect(pcanon(materializeRegs(w.relay.c.checkpoint()))).toBe(before);
      learn(w, R(w, 'A'));
      replayAll(w, 'A');
      expect(outcome(w, 'A:1').trimmed).toBe(1);
      expect(flush(w, 'A')).toEqual(['admitted']);
      okWorld(w);
      const stale = author(w, 'B', setOp(['z'], 'old')) as TailEntry; // B never learned: authored under g0
      const cp = w.checkpoint as NonNullable<World['checkpoint']>;
      const core: RelayCore = {
        instance: cp.instance,
        stores: [createRegisterStore()],
        admission: newAdmission(),
        receipts: new Map(),
        extent: cp.extent,
        preCutMax: cp.preCutMax,
        everMax: {},
        refused: new Map(),
      };
      core.stores[0].load(cp.registers);
      expect(() =>
        [
          ...w.journal.slice(cp.at),
          { kind: 'env', env: stale.env } as JournalEntry,
        ].forEach((e) => applyEntry(core, e)),
      ).toThrow(/inconsistent checkpoint/);
    }
  });

  it('D5 kill target: cites of the loser, both, or the winner are all covered ⇒ apply; the fold decides', () => {
    for (const keep of [['A'], ['A', 'B'], ['B']]) {
      const w = W();
      const x = committed(w, 'A', setOp(['x'], 'loser'));
      const y = committed(w, 'B', setOp(['x'], 'winner'));
      copyTo(w, x, 'C');
      copyTo(w, y, 'C');
      author(w, 'C', setOp(['x'], 'c'), {
        lower: (op) => ({
          ...op,
          cites: (op.cites ?? []).filter((d) => keep.includes(d.origin)),
        }),
      });
      cut(w, 'reaper', 'replay');
      learn(w, R(w, 'C'));
      replayAll(w, 'C');
      expect(flush(w, 'C')).toEqual(['admitted']);
      expect(relayValue(w, ['x'])).toBe('c');
      okWorld(w);
    }
  });

  it('D10: an old-generation peer copy delivered after the cut is refused by the replica; without the fence it diverges', () => {
    for (const noReplicaFence of [false, true]) {
      const w = W({ noReplicaFence });
      committed(w, 'A', setOp(['x'], 1));
      const late = author(w, 'A', setOp(['x'], 'late')) as TailEntry;
      cut(w, 'migration', 'discard');
      learn(w, R(w, 'B'));
      const res = toReplica(w, late.env, R(w, 'B'));
      sync(w);
      observe(w);
      if (!noReplicaFence) {
        expect(res).toBe('dead');
        expect(Object.fromEntries(w.violations)).toEqual({});
      } else
        expect(w.violations.get('converge')).toMatch(/B on g1 materializes/);
    }
  });

  it('an offline create applies; an untouched path replays across 1, 2 and 5 cuts; two pending writes on one path both apply', () => {
    const create = W();
    author(create, 'A', setOp(['z'], 'new'));
    cut(create, 'reaper', 'replay');
    learn(create, R(create, 'A'));
    replayAll(create, 'A');
    expect(flush(create, 'A')).toEqual(['admitted']);
    okWorld(create);
    for (const cuts of [1, 2, 5]) {
      const w = W();
      committed(w, 'A', setOp(['x'], 1));
      author(w, 'A', setOp(['x'], 2));
      author(w, 'A', setOp(['x'], 3));
      for (let i = 0; i < cuts; i++) cut(w, 'reaper', 'replay');
      learn(w, R(w, 'A'));
      replayAll(w, 'A');
      expect(flush(w, 'A')).toEqual(['admitted', 'admitted']);
      expect(relayValue(w, ['x'])).toBe(3);
      okWorld(w);
    }
  });

  it('accepted residual: a re-create citing a dropped tombstone ⇒ CONFLICT; re-author (the raw LIST) writes it again, admitted', () => {
    const w = W();
    copyTo(w, committed(w, 'A', setOp(['z'], 1)), 'B');
    copyTo(w, committed(w, 'B', delOp(['z'])), 'A');
    const t = author(w, 'A', setOp(['z'], 'again')) as TailEntry;
    cut(w, 'reaper', 'replay');
    learn(w, R(w, 'A'));
    replayAll(w, 'A');
    expect(R(w, 'A').unresolved.map((c) => c.entry.intent.id)).toEqual([
      t.intent.id,
    ]);
    resolve(w, R(w, 'A'), true);
    expect(toRelay(w, lastTail(w, 'A').env)).toBe('admitted');
    expect(relayValue(w, ['z'])).toBe('again');
    okWorld(w);
  });

  it('a bump intent without authority, pending across the cut, is surfaced as a conflict (remains open)', () => {
    const w = W({}, owner);
    committed(w, 'A', setOp(['x'], 1));
    author(w, 'B', setOp(['x'], 'b'), { bump: true });
    cut(w, 'reaper', 'replay');
    learn(w, R(w, 'B'));
    replayAll(w, 'B');
    expect(R(w, 'B').unresolved.map((x) => x.cause)).toEqual(['unauthorized']);
    okWorld(w);
  });
});

describe('generation cut: pinned — the T3 ledger', () => {
  it("the discriminating schedule: A's first epoch-0 `set x` admitted but NOT ingested ⇒ the ledger fails at once; the r4 proxy (covers ∨ first ≤ h ≤ settled) passed it", () => {
    for (const omitIngest of [false, true]) {
      const w = W({ omitIngest });
      for (let i = 1; i <= 3; i++) committed(w, 'A', setOp([`x${i}`], i)); // A#3 is the victim
      const a3 = w.journal.length;
      const env = (w.journal[a3 - 1] as { env: OpEnvelope }).env;
      const d = { origin: env.origin, hlc: env.hlc };
      const adm = w.relay.admission;
      const proxy =
        w.relay.c.covers(['x3'], d) ||
        (compareHlc(d.hlc, adm.settled['A']) <= 0 &&
          compareHlc(d.hlc, adm.first['A']) >= 0);
      expect(proxy).toBe(true); // the killed proxy certifies the op either way
      expect(w.relay.receipts.get('A')?.get('g0')?.versions.has(3)).toBe(true);
      sync(w);
      observe(w);
      if (!omitIngest) expect(Object.fromEntries(w.violations)).toEqual({});
      else
        expect(w.violations.get('ledger')).toMatch(/g0:A#3@\["x3"\]: absent/);
    }
  });

  it("Q2: A's acked `set x=1` at epoch 5, B's acked epoch-0 `set x=2` citing A ⇒ x=2; n36 loses B's watermark (sibling + accounting kept) ⇒ A is live again and wins (x=1) — the SUPPRESSION check names it, retention alone would pass", () => {
    for (const dropWater of [false, true]) {
      const w = W({ dropWater }, owner);
      for (let i = 5; i >= 1; i--)
        committed(w, 'A', setOp(['x'], i), { bump: true }); // x=1 at epoch 5
      expect(w.relay.c.maxEpoch(['x'])).toBe(5);
      committed(w, 'B', setOp(['y'], 1));
      committed(w, 'B', setOp(['z'], 1));
      copyTo(w, lastTail(w, 'A'), 'B');
      const b = committed(w, 'B', setOp(['x'], 2), { lower: atEpoch(0) }); // B#3: the n36 victim
      expect(b.env.ops[0].cites?.map((c) => c.origin)).toEqual(['A']);
      sync(w);
      observe(w);
      expect(lMissing(w.ledger, w.relay.c.checkpoint())).toEqual([]); // retention holds either way
      if (!dropWater) {
        expect(relayValue(w, ['x'])).toBe(2);
        expect(Object.fromEntries(w.violations)).toEqual({});
        cut(w, 'reaper', 'replay'); // the cut keeps B only; the obligation moves to the old marks
        okWorld(w);
      } else {
        expect(relayValue(w, ['x'])).toBe(1); // the acknowledged supersession is gone
        expect(w.violations.get('ledger')).toMatch(
          /acked supersession.*A@\d+\.\d+ live/,
        );
      }
    }
  });

  it("Q3, 5 steps: A's sole acked `set x=1` (no cites); a retention defect raises water[A] = A's stamp at x on BOTH twins (sibling + accounting kept); x disappears; retention and both suppression checks pass; the cut drops x, the seed omits it — under the r7 ledger the record is discharged `dropped` and EVERY class stays silent (A's acked write is gone from A's own screen); the liveness check names it before the cut (`ledger`) and refuses the discharge (`ledger-discharge`)", () => {
    for (const r7Ledger of [true, false]) {
      const w = W({ r7Ledger });
      const a = committed(w, 'A', setOp(['x'], 1)); // 1. acknowledged, no citations
      expect(a.env.ops[0].cites).toEqual([]);
      const rec = w.ledger.recs.find((r) => r.key === oPathKey(['x'])) as LRec;
      expect(rec.done).toBeUndefined();
      excessWater([w.relay.u, w.relay.c], ['x'], 'A', a.env.hlc); // 2. the defect, on both twins
      const regs = w.relay.c.checkpoint();
      expect(
        regs.find((r) => pathKey(r.path) === pathKey(['x']))?.siblings,
      ).toHaveLength(1);
      expect(relayValue(w, ['x'])).toBeUndefined(); // 3. the acknowledged value disappears
      expect(lMissing(w.ledger, regs)).toEqual([]); // 4. retention passes ...
      expect(lSuppress(w.ledger.marks, regs)).toEqual([]); // ... and both suppression checks
      expect(lSuppress(w.ledger.oldMarks, regs)).toEqual([]);
      expect(lHidden(w.ledger, regs)).toEqual([
        'g0:A#1@["x"]: acked effect hidden under water A@' +
          `${a.env.hlc.p}.${a.env.hlc.l}, no acked cite requires it`,
      ]);
      sync(w);
      observe(w); // the twins agree: every differential check is silent
      if (r7Ledger) expect(Object.fromEntries(w.violations)).toEqual({});
      else
        expect(w.violations.get('ledger')).toMatch(
          /live relay: 1 g0:A#1@\["x"\]: acked effect hidden/,
        );
      const g = cut(w, 'reaper', 'replay'); // 5. D-a′ sees nothing live at x and drops the register
      expect(oKept(g.source).has(oPathKey(['x']))).toBe(false);
      expect(g.seed.some((r) => pathKey(r.path) === pathKey(['x']))).toBe(
        false,
      ); // the seed omits x
      if (r7Ledger) {
        expect(rec.done).toBe('dropped'); // corruption accepted as a structural discharge
        learn(w, R(w, 'A'));
        expect(lookup(R(w, 'A').u.materialize(), ['x']).found).toBe(false); // gone from its author too
        okWorld(w); // every class silent: the gap the liveness check closes
      } else {
        expect(rec.done).toBeUndefined();
        expect(w.violations.get('ledger-discharge')).toMatch(
          /g1 \(reaper\): not discharged as dropped: g0:A#1@\["x"\]: acked effect hidden/,
        );
        expect(lMissing(w.ledger, w.relay.c.checkpoint())).toEqual([
          'g0:A#1@["x"]: absent',
        ]); // still named
      }
    }
  });

  it("Retention, 4 steps: A's sole acked `set x=1` (no cites); the pre-cut check passes; at n43b's point (after that check, before the source is read) the WHOLE register x is removed from both twins (admission, receipts, ledger kept); the hidden check skips the absent sibling, D-a′ has no x, so an unchecked discharge marks the record `dropped` and every invoked check passes — the specified cut names the loss on the source (`ledger`) and refuses the discharge (`ledger-discharge`)", () => {
    for (const r7Ledger of [true, false]) {
      const w = W({ dropRegisterAtCut: true, r7Ledger });
      const a = committed(w, 'A', setOp(['x'], 1)); // 1. acknowledged, no citations
      expect(a.env.ops[0].cites).toEqual([]);
      const rec = w.ledger.recs.find((r) => r.key === oPathKey(['x'])) as LRec;
      expect(
        w.relay.receipts.get('A')?.get('g0')?.versions.has(a.env.version),
      ).toBe(true);
      sync(w);
      observe(w);
      expect(Object.fromEntries(w.violations)).toEqual({}); // 2. the last check before the cut passes
      const before = structuredClone(w.ledger);
      const g = cut(w, 'reaper', 'replay'); // 2. ... and inside the cut x is removed from u and c
      expect(w.n['dropAtCut']).toBe(1);
      expect(g.source.some((r) => pathKey(r.path) === pathKey(['x']))).toBe(
        false,
      );
      expect(lHidden(before, g.source)).toEqual([]); // 3. the hidden check skips the absent sibling
      expect(oKept(g.source).has(oPathKey(['x']))).toBe(false); // 3. ... and D-a′ has no x
      expect(lMissing(before, g.source)).toEqual(['g0:A#1@["x"]: absent']); // what a source check sees
      expect(g.seed.some((r) => pathKey(r.path) === pathKey(['x']))).toBe(
        false,
      ); // the seed omits x
      expect(w.n['dropSeedOmits']).toBe(1);
      if (r7Ledger) {
        expect(rec.done).toBe('dropped'); // 3. the loss accepted as a structural discharge
        learn(w, R(w, 'A'));
        expect(lookup(R(w, 'A').u.materialize(), ['x']).found).toBe(false); // gone from its author too
        okWorld(w); // 4. every invoked check passes (the post-cut `lMissing` skips discharged records)
      } else {
        expect(rec.done).toBeUndefined();
        expect(w.violations.get('ledger')).toMatch(
          /^cut source g1 \(reaper\): 1 acked op\(s\) lost, g0:A#1@\["x"\]: absent$/,
        );
        expect(w.violations.get('ledger-discharge')).toMatch(
          /^g1 \(reaper\): not discharged as dropped: g0:A#1@\["x"\]: absent$/,
        );
        expect(lMissing(w.ledger, w.relay.c.checkpoint())).toEqual([
          'g0:A#1@["x"]: absent',
        ]); // still named
      }
    }
  });

  it('r7, premise moved — the early cite needs the adversarial channel: a supersession acked BEFORE the op it cites is lost at the cut when that op replays verbatim — an HONEST writer never cites the pending peer copy, the uniform gate refuses it when one does (n42 ⇒ D6-fresh, a Conflict), and only both off together (n42 + n40) lose it ⇒ T3-resurrect', () => {
    for (const [citePeer, ungatedFresh] of [
      [false, false],
      [true, false],
      [true, true],
    ]) {
      const w = W({ citePeer, ungatedFresh }, owner);
      const ta = author(w, 'A', setOp(['x'], 1), { bump: true }) as TailEntry; // pending at A
      copyTo(w, ta, 'B');
      const tb = author(w, 'B', setOp(['x'], 2), {
        lower: atEpoch(0),
      }) as TailEntry;
      const cited = tb.env.ops[0].cites?.some((c) => c.origin === 'A') ?? false;
      expect(cited).toBe(citePeer); // B folds A's peer copy (x=1 on screen) but cites only relay-known dots
      expect(toRelay(w, tb.env)).toBe(
        citePeer && !ungatedFresh ? 'unknown-citation' : 'admitted',
      );
      cut(w, 'reaper', 'replay');
      learn(w, R(w, 'A'));
      replayAll(w, 'A');
      expect(flush(w, 'A')).toEqual(['admitted']);
      sync(w);
      observe(w);
      if (!citePeer) {
        // honest: B's write is concurrent with A's bump, never a supersession — A@epoch 1 wins by the fold
        expect(relayValue(w, ['x'])).toBe(1);
        expect(Object.fromEntries(w.violations)).toEqual({});
      } else if (!ungatedFresh) {
        expect(R(w, 'B').unresolved.map((c) => c.cause)).toEqual([
          'refused-cite',
        ]);
        expect(w.violations.get('D6-fresh')).toMatch(
          /g0:B#1 \(fresh\) refused at the relay/,
        );
        expect(beyondPeer(w)).toEqual({});
      } else {
        expect(relayValue(w, ['x'])).toBe(1); // A@epoch 1 is live again and beats B's acked write
        expect(w.violations.get('T3-resurrect')).toMatch(/A@\d+\.\d+ live/);
      }
    }
  });

  it('the ledger follows acked ops across cuts and a relay crash: retained in the seed with full identity, discharged only by a cite, a same-origin replacement or a D-a′ drop; n32 corrupts a value ⇒ caught', () => {
    for (const corruptIngest of [false, true]) {
      const w = W({ corruptIngest });
      committed(w, 'A', setOp(['x'], 1));
      committed(w, 'A', setOp(['y'], 1));
      committed(w, 'A', setOp(['z'], 1)); // the victim under n32
      copyTo(w, committed(w, 'B', delOp(['k'])), 'A');
      committed(w, 'A', setOp(['k'], 'again')); // cites B's tombstone: superseded
      relayCheckpoint(w);
      cut(w, 'reaper', 'replay');
      relayCrash(w, () => 0.9);
      cut(w, 'reaper', 'replay');
      sync(w);
      observe(w);
      const open = w.ledger.recs.filter((r) => !r.done).map((r) => r.key);
      expect(open.sort()).toEqual(['["k"]', '["x"]', '["y"]', '["z"]']);
      if (!corruptIngest) expect(Object.fromEntries(w.violations)).toEqual({});
      else
        expect(w.violations.get('ledger')).toMatch(
          /A#3@\["z"\]: holds .*corrupt/,
        );
    }
  });
});

describe('generation cut: pinned — client boundaries (D-d welcomes + crash points, reboots, D-b, D-c, D-e)', () => {
  it('D-d: a STALE welcome (an older generation) arriving after the newer one and after new-generation traffic is ignored; n21 installs it', () => {
    for (const acceptStale of [false, true]) {
      const w = W({ acceptStale });
      committed(w, 'A', setOp(['x'], 1));
      cut(w, 'reaper', 'replay'); // g1 welcome queued
      const g1 = R(w, 'B').inbox[0];
      cut(w, 'reaper', 'replay'); // g2 welcome queued
      R(w, 'B').inbox = [R(w, 'B').inbox[1]];
      deliverWelcome(w, R(w, 'B'), 0); // B installs g2
      committed(w, 'B', setOp(['y'], 2)); // new-generation traffic
      R(w, 'B').inbox.push(g1);
      deliverWelcome(w, R(w, 'B'), 0); // the stale g1 welcome
      sync(w);
      observe(w);
      if (!acceptStale) {
        expect(R(w, 'B').instance).toBe('g2');
        expect(w.n['welcomeStale']).toBe(1);
        expect(Object.fromEntries(w.violations)).toEqual({});
      } else {
        expect(R(w, 'B').instance).toBe('g1');
        expect(w.violations.get('crash')).toMatch(/B on g1 holds g2:B#1/);
      }
    }
  });

  it('D-d: a crash during installation — ATOMIC ⇒ nothing half-installed; n18 ⇒ new registers + old outbox', () => {
    for (const nonAtomicInstall of [false, true]) {
      const w = W({ nonAtomicInstall });
      committed(w, 'A', setOp(['x'], 1));
      author(w, 'A', setOp(['x'], 2)); // pending
      cut(w, 'reaper', 'replay');
      const rep = R(w, 'A');
      sync(w); // the record as of the last step boundary
      deliverWelcome(w, rep, rep.inbox.length - 1, 2); // crash after registers + instance, before the outbox
      sync(w);
      observe(w);
      if (!nonAtomicInstall) {
        expect(rep.instance).toBe('g0'); // nothing of the installation survived; a fresh welcome is queued
        learn(w, rep);
        replayAll(w, rep.id);
        expect(flush(w, 'A')).toEqual(['admitted']);
        okWorld(w);
      } else {
        expect(rep.instance).toBe('g1');
        expect(w.violations.get('crash')).toMatch(
          /A on g1 holds g0:A#[12] in its outbox outside any rebase/,
        );
      }
    }
  });

  it('D-d: a crash after the replay dequeue — ATOMIC ⇒ the entry is still in the cursor; n19 ⇒ it vanishes (T3)', () => {
    for (const nonAtomicReplay of [false, true]) {
      const w = W({ nonAtomicReplay });
      committed(w, 'A', setOp(['x'], 1));
      author(w, 'A', setOp(['x'], 2));
      cut(w, 'reaper', 'replay');
      learn(w, R(w, 'A'));
      replayStep(w, R(w, 'A'), 1);
      // r9 (premise moved): the no-persist restart replays nothing until a welcome installs
      expect(R(w, 'A').installed).toBe(false);
      learn(w, R(w, 'A'));
      replayAll(w, 'A');
      flush(w, 'A');
      sync(w);
      finalClassification(w);
      if (!nonAtomicReplay) expect(outcome(w, 'A:2').admitted).toBe(1);
      else expect(w.violations.get('T3')).toMatch(/intent A:2 vanished/);
    }
  });

  it('reboot: a reboot continues its origin and version counter and sends nothing before its welcome; across a cut the receipts trim the admitted entry and the rest replays once', () => {
    const w = W();
    committed(w, 'A', setOp(['x'], 1)); // acked, ack lost
    author(w, 'A', setOp(['y'], 2)); // pending
    sync(w);
    expect(w.relay.admission.admitted.has('A#2')).toBe(false);
    reload(w, R(w, 'A'), true);
    expect(R(w, 'A').origin).toBe('A');
    expect(w.relay.admission.admitted.has('A#2')).toBe(false); // C7: nothing before its welcome
    author(w, 'A', setOp(['z'], 3)); // before any welcome, on the same origin
    expect(lastTail(w, 'A').env.version).toBe(3); // the counter continues
    cut(w, 'reaper', 'replay');
    learn(w, R(w, 'A'));
    replayAll(w, 'A');
    flush(w, 'A');
    sync(w);
    expect(outcome(w, 'A:1')).toMatchObject({ admitted: 1, trimmed: 1 }); // by its receipt
    expect(outcome(w, 'A:2').admitted).toBe(1);
    expect(outcome(w, 'A:3').admitted).toBe(1);
    okWorld(w);
  });

  it('D-b: local coverage resting on PEER-held evidence the relay has not admitted ⇒ the relay refuses ⇒ Conflict; n25 (ignored) ⇒ D6-drop', () => {
    for (const ignoreDrop of [false, true]) {
      const w = W({ ignoreDrop, citePeer: true }); // r7: A's original write cites B's PEER-held write (n42)
      const ty = author(w, 'B', setOp(['x'], 'y')) as TailEntry;
      copyTo(w, ty, 'A');
      author(w, 'A', setOp(['x'], 'a')); // cites B's pending write
      cut(w, 'reaper', 'replay');
      learn(w, R(w, 'B'));
      learn(w, R(w, 'A'));
      replayAll(w, 'B');
      expect(toReplica(w, lastTail(w, 'B').env, R(w, 'A'))).toBe('ok'); // B's replay reaches A by peer copy first
      replayAll(w, 'A'); // covered locally
      expect(R(w, 'A').unresolved).toEqual([]);
      expect(flush(w, 'A')).toEqual(['unknown-citation']); // the relay never saw B's replay
      sync(w);
      observe(w);
      if (!ignoreDrop) {
        expect(R(w, 'A').unresolved.map((x) => x.cause)).toEqual([
          'refused-cite',
        ]);
        expect(beyondPeer(w)).toEqual({}); // n42 channel: only the discipline breach itself (`stamp-discipline`)
        expect(w.violations.get('stamp-discipline')).toBeDefined();
      } else
        expect(w.violations.get('D6-drop')).toMatch(/A still holds refused/);
    }
  });

  it('D-b′: a refusal is DURABLE (journaled `refuse` rows) — a late duplicate of a refused envelope is refused again; n27 admits it after the Conflict', () => {
    for (const forgetRefusals of [false, true]) {
      const w = W({ forgetRefusals, citePeer: true }); // r7: as the D-b pin, through n42
      const ty = author(w, 'B', setOp(['x'], 'y')) as TailEntry;
      copyTo(w, ty, 'A');
      author(w, 'A', setOp(['x'], 'a'));
      cut(w, 'reaper', 'replay');
      learn(w, R(w, 'B'));
      learn(w, R(w, 'A'));
      replayAll(w, 'B');
      toReplica(w, lastTail(w, 'B').env, R(w, 'A'));
      replayAll(w, 'A');
      const refused = lastTail(w, 'A').env;
      expect(toRelay(w, refused)).toBe('unknown-citation');
      flush(w, 'B'); // now the relay holds the evidence
      const late = toRelay(w, refused); // a late network duplicate
      sync(w);
      observe(w);
      if (!forgetRefusals) {
        expect(late).toBe('unknown-citation');
        expect(beyondPeer(w)).toEqual({}); // n42 channel: only the discipline breach itself (`stamp-discipline`)
        expect(w.violations.get('stamp-discipline')).toBeDefined();
      } else {
        expect(late).toBe('admitted');
        expect(w.violations.get('T3')).toMatch(
          /admitted after it was classified|reached the tail policy/,
        );
      }
    }
  });

  it('D-b″ (a refusal crash): outbox persisted → the relay journals a refusal → the author crashes before persisting its Conflict → restart resends in the SAME generation ⇒ the refusal is replied again ⇒ Conflict + rehydrate; n30 (silent) ⇒ the refused edit stays pending and visible', () => {
    for (const silentRefusals of [false, true]) {
      // r7 (premise moved): C's carry of A's PEER-held bump is the adversarial channel (n42); an honest
      // C stamps from its relay-known view and is admitted (the last assertion below)
      const w = W({ silentRefusals, citePeer: true }, owner);
      const a1 = author(w, 'A', setOp(['x'], 1), { bump: true }) as TailEntry; // not yet at the relay
      copyTo(w, a1, 'C');
      const c1 = author(w, 'C', setOp(['x'], 'c')) as TailEntry; // carries A's epoch 1 (n42)
      sync(w); // 1. the author's outbox is persisted
      expect(toRelay(w, c1.env)).toBe('epoch-bump'); // 2. the relay journals the refusal (and replies)
      // 3. crash before the Conflict persisted; 4. the restart sends nothing before its welcome
      // (the resend moved back to the welcome install, same verdicts)
      reload(w, R(w, 'C'));
      expect(R(w, 'C').unresolved.length).toBe(0);
      deliverWelcome(w, R(w, 'C'), R(w, 'C').inbox.length - 1); // the same-generation welcome resends
      while (R(w, 'C').inbox.length) deliverWelcome(w, R(w, 'C'), 0);
      sync(w);
      observe(w);
      const shown = lookup(R(w, 'C').u.materialize(), ['x']);
      if (!silentRefusals) {
        expect(R(w, 'C').unresolved.map((x) => x.cause)).toEqual([
          'refused-epoch',
        ]);
        expect(R(w, 'C').tail).toEqual([]);
        // the optimistic local effect is retracted; r9 (premise moved): the NO-PERSIST restart forgot
        // A's unsequenced peer copy (r6–r8.1 kept it visible, x = 1), the relay never admitted it ⇒ absent
        expect(shown).toEqual({ found: false, value: undefined });
        expect(outcome(w, c1.intent.id)).toMatchObject({
          admitted: 0,
          conflicts: 1,
        });
        expect(w.violations.get('D6-fresh')).toMatch(
          /g0:C#1 \(fresh\) refused at the relay \(epoch-bump\)/,
        );
        expect(beyondPeer(w)).toEqual({});
      } else {
        expect(R(w, 'C').tail.map((t) => t.intent.id)).toEqual([c1.intent.id]); // pending forever
        expect(shown).toEqual({ found: true, value: 'c' }); // and visible
        expect(w.violations.get('D6-drop')).toMatch(
          /C re-applied refused g0:C#1/,
        );
      }
    }
    // Honest: the same schedule without n42 — C cites nothing it did not get from the relay
    const h = W({}, owner);
    const ha = author(h, 'A', setOp(['x'], 1), { bump: true }) as TailEntry;
    copyTo(h, ha, 'C');
    const hc = author(h, 'C', setOp(['x'], 'c')) as TailEntry;
    expect(hc.env.ops[0].epoch).toBe(0); // no carry of the peer-held bump
    expect(toRelay(h, hc.env)).toBe('admitted');
    okWorld(h);
  });

  it("Receipt union (r9's finding `T3-recrash`, re-stated r9.1 — both replica variants): a replay reaches the wire, the client crashes before its record holds the replayed entry, the relay admits it under the REPLAY's generation, a second cut follows — the record's ORIGINAL entry is trimmed at the g2 install (receipt (B, g1, {1}) holds version 1: membership across instances), nothing replays, the write is admitted ONCE and a superseding write stays superseding; n45 (the per-instance trim) keeps it, replays it and it is admitted twice — and, superseded, B's dot returns LIVE", () => {
    for (const trimPerInstance of [false, true])
      for (const persistRegisters of [false, true])
        for (const supersede of [false, true]) {
          const w = W({ persistRegisters, trimPerInstance });
          const B = R(w, 'B');
          author(w, 'B', setOp(['a'], 'b1')); // 1. B's pending write g0:B#1
          sync(w);
          cut(w, 'reaper', 'replay'); // 2. a cut; B installs g1, its cursor holds g0:B#1
          learn(w, B);
          sync(w);
          expect(B.rebase?.remaining.map((t) => gkey(t.env))).toEqual([
            'g0:B#1',
          ]);
          replayStep(w, B, 2); // 3. the replay g1:B#1 is ON THE WIRE; B crashes before its record holds it
          expect(B.rebase?.remaining.map((t) => gkey(t.env))).toEqual([
            'g0:B#1',
          ]);
          const wire = (w.authored.get('B') as OpEnvelope[]).at(
            -1,
          ) as OpEnvelope;
          expect(gkey(wire)).toBe('g1:B#1');
          expect(toRelay(w, wire)).toBe('admitted'); // 4. admitted, receipt (B, g1, {1})
          expect(receiptsCanon(w.relay.receipts)).toMatch(/B.*g1.*1/);
          expect(
            w.relay.receipts.get('B')?.get('g0')?.versions.has(1) ?? false,
          ).toBe(false);
          if (supersede) {
            learn(w, R(w, 'C')); // C's welcome holds g1:B#1 (relay-known)
            const c = committed(w, 'C', setOp(['a'], 'c')); // C supersedes it (cites B's dot)
            expect(c.env.ops[0].cites?.map((x) => x.origin)).toEqual(['B']);
          }
          cut(w, 'reaper', 'replay'); // 5. a second cut (g2); B's sibling dropped if superseded
          const trimmed0 = w.n['trimmed'] ?? 0;
          learn(w, B); // 6. B installs g2 and trims its tail by the receipts
          replayAll(w, 'B');
          const answers = flush(w, 'B');
          sync(w);
          observe(w);
          if (!trimPerInstance) {
            // Version 1 is held by (B, g1) ⇒ the original g0 entry is trimmed, never resent
            expect((w.n['trimmed'] ?? 0) - trimmed0).toBe(1);
            expect(B.rebase).toBeUndefined();
            expect(answers).toEqual([]);
            expect(outcomeOf(w, 'B:1').admitted).toBe(1);
            expect(w.n['recrashKept'] ?? 0).toBe(0);
            if (supersede) {
              // the acked supersession holds: B's dot is NOT live in g2, the value is C's
              expect(
                w.relay.c.siblings(['a']).map((x) => x.origin),
              ).not.toContain('B');
              expect(
                lSuppress(w.ledger.oldMarks, w.relay.c.checkpoint()),
              ).toHaveLength(0);
              expect(relayValue(w, ['a'], 'custom')).toBe('c');
            } else expect(relayValue(w, ['a'], 'custom')).toBe('b1');
            expect(Object.fromEntries(w.violations)).toEqual({}); // every class silent
            continue;
          }
          // n45: the per-instance trim looks up (B, g0, 1), finds nothing, replays g2:B#1 verbatim
          expect(answers).toEqual(['admitted']);
          expect(outcomeOf(w, 'B:1').admitted).toBe(2);
          expect(w.n['recrashKept']).toBe(1);
          expect(w.violations.get('T3-recrash')).toMatch(
            /B installs g2 and keeps g0:B#1 \(B:1\) though the intent was admitted/,
          );
          expect(w.violations.get('T3-double')).toMatch(
            /intent B:1 admitted twice \(latest g2:B#1\)/,
          );
          if (supersede) {
            // the acked supersession is undone: B's dot is live again beside C's in g2
            expect(
              w.relay.c
                .siblings(['a'])
                .map((x) => x.origin)
                .sort(),
            ).toEqual(['B', 'C']);
            expect(
              lSuppress(w.ledger.oldMarks, w.relay.c.checkpoint()),
            ).toHaveLength(1);
            expect(w.violations.get('T3-resurrect')).toMatch(/B@/);
            expect(relayValue(w, ['a'], 'custom')).toBe('b1'); // a selecting fold shows the resurrected value
          }
          const v = Object.fromEntries(w.violations);
          for (const c of ['T3-recrash', 'T3-double', 'T3-resurrect'])
            delete v[c];
          expect(v).toEqual({}); // every other class silent: this one path is the finding
        }
  });

  it('T3-apply counts application INVOCATIONS: a duplicate delivery of the same envelope is deduplicated; n35 applies it twice (one envelope identity — the r4.1 Set could not see it)', () => {
    for (const noReplicaDedup of [false, true]) {
      const w = W({ noReplicaDedup });
      const a = committed(w, 'A', setOp(['x'], 1));
      expect(toReplica(w, a.env, R(w, 'B'))).toBe('ok');
      toReplica(w, a.env, R(w, 'B')); // a network duplicate
      sync(w);
      observe(w);
      if (!noReplicaDedup) expect(Object.fromEntries(w.violations)).toEqual({});
      else
        expect(w.violations.get('T3-apply')).toMatch(
          /B applied intent A:1 2 times in one fold lifetime/,
        );
    }
  });

  it('same-generation order: an OLDER snapshot of the installed generation arriving after later traffic is ignored; n34 installs it and loses the ingested envelope', () => {
    for (const acceptOlderSnapshot of [false, true]) {
      const w = W({ acceptOlderSnapshot });
      postWelcome(w, R(w, 'B')); // a snapshot at seq s0, still in transit
      const a = committed(w, 'A', setOp(['x'], 1)); // admitted at a later seq
      copyTo(w, a, 'B'); // B ingests it (the delivery carries its seq)
      deliverWelcome(w, R(w, 'B'), 0); // the older snapshot arrives
      sync(w);
      observe(w);
      if (!acceptOlderSnapshot) {
        expect(w.n['welcomeOlderThanTraffic']).toBe(1);
        expect(lookup(R(w, 'B').u.materialize(), ['x'])).toEqual({
          found: true,
          value: 1,
        });
        expect(Object.fromEntries(w.violations)).toEqual({});
      } else {
        expect(lookup(R(w, 'B').u.materialize(), ['x']).found).toBe(false); // replaced by older state
        expect(w.violations.get('welcome-order')).toMatch(
          /B installed g0@0 and lost ingested A#1/,
        );
      }
    }
  });

  it("Q4: B's snapshot queued at s0; A's write reaches B by PEER copy first; the relay admits it at s1 and its echo to B is DEDUPLICATED — seq knowledge still advances, so the older snapshot is ignored; n38 (dedup before seq) installs it and erases the write", () => {
    for (const dedupBeforeSeq of [false, true]) {
      const w = W({ dedupBeforeSeq });
      postWelcome(w, R(w, 'B')); // 1. B's snapshot at s0, in transit
      const a = author(w, 'A', setOp(['x'], 1)) as TailEntry;
      expect(toReplica(w, a.env, R(w, 'B'))).toBe('ok'); // 2. peer copy: no relay seq yet
      expect(R(w, 'B').peerHeld.size).toBe(1);
      expect(toRelay(w, a.env)).toBe('admitted'); // 3. the relay admits it at s1
      expect(toReplica(w, a.env, R(w, 'B'))).toBe('dup'); // 4. the relay echo, deduplicated
      deliverWelcome(w, R(w, 'B'), 0); // 5. the older snapshot
      sync(w);
      observe(w);
      if (!dedupBeforeSeq) {
        expect(R(w, 'B').maxSeq).toBe(w.seqOf.get(gkey(a.env)));
        expect(R(w, 'B').peerHeld.size).toBe(0); // dropped on its echo
        expect(w.n['welcomeOlderThanTraffic']).toBe(1);
        expect(lookup(R(w, 'B').u.materialize(), ['x'])).toEqual({
          found: true,
          value: 1,
        });
        expect(Object.fromEntries(w.violations)).toEqual({});
      } else {
        expect(R(w, 'B').peerHeld.size).toBe(0); // the echo dropped it (as specified) but taught no seq
        expect(lookup(R(w, 'B').u.materialize(), ['x']).found).toBe(false); // erased by the older snapshot
        expect(w.violations.get('welcome-order')).toMatch(
          /B installed g0@0 and lost ingested A#1/,
        );
      }
    }
  });

  it('a peer copy NOT yet echoed survives a same-generation snapshot install (retained, re-ingested); n38b erases it until the echo', () => {
    for (const noPeerRetain of [false, true]) {
      const w = W({ noPeerRetain });
      const a = author(w, 'A', setOp(['x'], 1)) as TailEntry;
      expect(toReplica(w, a.env, R(w, 'B'))).toBe('ok'); // peer copy; the relay has not admitted it
      postWelcome(w, R(w, 'B')); // a same-generation snapshot without it
      deliverWelcome(w, R(w, 'B'), 0);
      sync(w);
      observe(w);
      if (!noPeerRetain) {
        expect(lookup(R(w, 'B').u.materialize(), ['x'])).toEqual({
          found: true,
          value: 1,
        });
        expect(toRelay(w, a.env)).toBe('admitted');
        expect(toReplica(w, a.env, R(w, 'B'))).toBe('dup'); // the echo drops it from the held set
        expect(R(w, 'B').peerHeld.size).toBe(0);
        okWorld(w);
      } else {
        expect(lookup(R(w, 'B').u.materialize(), ['x']).found).toBe(false);
        expect(w.violations.get('peer-retain')).toMatch(
          /B installed g0@\d+ and lost peer copy g0:A#1/,
        );
      }
    }
  });

  it('D-d: installation re-applies only own writes the welcome has NOT admitted; n26 re-applies an admitted one over a collected welcome (C5 at install)', () => {
    for (const reapplyAdmitted of [false, true]) {
      const w = W({ reapplyAdmitted, cfg: 'preserve' }); // preserve shows a resurrected sibling as a conflict value
      const c = committed(w, 'C', setOp(['x'], 'y')); // admitted; stays in C's outbox (no ack)
      copyTo(w, c, 'A');
      committed(w, 'A', setOp(['x'], 'q')); // supersedes it
      w.relay.c.settle(w.relay.admission.settled); // collected at the relay
      postWelcome(w, R(w, 'C')); // a same-generation welcome
      deliverWelcome(w, R(w, 'C'), R(w, 'C').inbox.length - 1);
      sync(w);
      observe(w);
      if (!reapplyAdmitted)
        expect(Object.fromEntries(w.violations)).toEqual({});
      else expect(w.violations.get('converge')).toMatch(/C on g0 materializes/);
    }
  });

  it('n22: a reload must restore client floors — without them the collected twin forgets an epoch its uncollected twin keeps', () => {
    // r9 (premise moved): the persisting replica; a no-persist restart rebuilds BOTH twins empty
    for (const noFloorRestore of [false, true]) {
      const w = W({ noFloorRestore, persistRegisters: true }, owner);
      const a = committed(w, 'A', setOp(['a'], 1), { bump: true });
      copyTo(w, a, 'B');
      const b = committed(w, 'B', setOp(['a'], 2), { lower: atEpoch(0) }); // non-carrying supersession
      copyTo(w, b, 'A');
      R(w, 'A').c.settle(R(w, 'A').admission.settled); // A's own sibling collected on the C twin
      sync(w);
      reload(w, R(w, 'A'));
      sync(w);
      observe(w);
      if (!noFloorRestore) expect(Object.fromEntries(w.violations)).toEqual({});
      else expect(w.violations.get('compaction')).toMatch(/A stamps differ/);
    }
  });

  it('D-c: a ready state — a write after pressing un-readies until flushed; a leave can complete the census; a join adds a not-ready member; zero conflicts for ready members', () => {
    const w = W();
    const a = committed(w, 'A', setOp(['x'], 1));
    copyTo(w, a, 'B', 'C');
    setConnected(w, 'C', false); // C is outside the census, holding a write citing A's dot
    author(w, 'C', setOp(['x'], 'c'));
    for (const id of ['A', 'B']) press(w, id);
    expect(w.declared.get('A')).toEqual({ ready: true, instance: 'g0' }); // A's own commit was answered
    author(w, 'B', setOp(['y'], 2)); // a write after pressing: B re-declares NOT ready at once
    expect(w.declared.get('B')?.ready).toBe(false);
    expect(consensusCheck(w)).toBeNull();
    flush(w, 'B'); // the relay's answer empties the outbox: B re-declares ready without re-pressing
    expect(w.declared.get('B')?.ready).toBe(true);
    setConnected(w, 'C', true); // a join: declared not ready
    expect(consensusCheck(w)).toBeNull();
    setConnected(w, 'C', false); // a leave: the rest is unanimous
    const g = consensusCheck(w) as Gen;
    expect(g.reason).toBe('consensus');
    expect([...(g.census as Set<string>)].sort()).toEqual(['A', 'B']);
    learn(w, R(w, 'A'));
    learn(w, R(w, 'B'));
    expect(w.n['conflicts'] ?? 0).toBe(0);
    expect(R(w, 'A').pressed || R(w, 'B').pressed).toBe(false); // a new generation starts with nobody pressed
    expect([...w.declared.values()].some((d) => d.ready)).toBe(false); // nobody declared ready
    okWorld(w);
  });

  it('the census reads ONLY declarations — an honest member that wrote after pressing is not counted ready although the relay never saw its write; n39 (a dishonest ready with a tail) cuts anyway, its tail replays under D5′ and the conflict is COUNTED, everything else intact', () => {
    for (const dishonestReady of [false, true]) {
      const w = W({ dishonestReady });
      copyTo(w, committed(w, 'A', setOp(['x'], 1)), 'B', 'C');
      copyTo(w, committed(w, 'B', setOp(['x'], 2)), 'C'); // supersedes A's dot at the relay
      for (const id of ['A', 'B', 'C']) press(w, id);
      learn(w, R(w, 'C'));
      const tc = author(w, 'C', [
        setOp(['k'], 'c'),
        setOp(['y'], 'c'),
      ]) as TailEntry; // after pressing; never delivered
      const g = consensusCheck(w);
      if (!dishonestReady) {
        expect(g).toBeNull(); // C's declaration went false with its write
        okWorld(w);
        continue;
      }
      expect(g?.reason).toBe('consensus'); // the relay trusted the flag
      learn(w, R(w, 'C'));
      replayAll(w, 'C');
      expect(w.leaked.has(tc.intent.id)).toBe(true);
      expect(w.violations.get('consensus')).toMatch(
        /C was ready at g1 yet replays C:1/,
      );
      w.violations.delete('consensus'); // n39: counted, not hidden — the rest of the world is intact
      expect(flush(w, 'C')).toEqual(['admitted']); // its pending write simply replays (covered: no cites)
      okWorld(w);
    }
  });

  it('D-c: a budget cut during a census resets every press; the next census needs fresh presses', () => {
    const w = W();
    for (const id of ['A', 'B']) press(w, id);
    setConnected(w, 'C', true);
    committed(w, 'A', delOp(['k']));
    enforceBudget(w, 0); // a droppable tombstone over budget 0: a reaper cut, not a consensus
    expect(w.gens[w.gens.length - 1].reason).toBe('reaper');
    expect([...w.replicas.values()].some((r) => r.pressed)).toBe(false);
    expect([...w.declared.values()].some((d) => d.ready)).toBe(false);
    okWorld(w);
  });

  it('D-e: a multi-op envelope (a set with its expansion clears, plus another path) replays as ONE unit; a conflict takes it whole; re-author re-stamps the whole raw list', () => {
    const w = W();
    committed(w, 'B', setOp(['b', 'c'], 1));
    copyTo(w, committed(w, 'C', delOp(['k'])), 'A');
    const t = author(w, 'A', [
      setOp(['b'], { c: 9 }),
      setOp(['k'], 'again'),
    ]) as TailEntry; // k cites C's (droppable) tombstone
    expect(t.env.ops.map((op) => [op.kind, op.path.join('.')])).toEqual([
      ['set', 'b'],
      ['set', 'k'],
    ]);
    cut(w, 'reaper', 'replay');
    learn(w, R(w, 'A'));
    replayAll(w, 'A');
    expect(R(w, 'A').unresolved.map((c) => c.entry.intent.id)).toEqual([
      t.intent.id,
    ]); // the whole envelope
    expect(relayValue(w, ['b'])).toEqual({ c: 1 }); // neither op landed
    resolve(w, R(w, 'A'), true);
    const again = lastTail(w, 'A');
    expect(again.env.ops.map((op) => op.path.join('.')).sort()).toEqual([
      'b',
      'b.c',
      'k',
    ]); // re-stamped: b's expansion clear of b.c
    expect(toRelay(w, again.env)).toBe('admitted');
    okWorld(w);
  });
});
