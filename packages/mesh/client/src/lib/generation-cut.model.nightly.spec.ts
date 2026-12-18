// the random sweeps of generation-cut.model.spec.ts; they run only with MMSTACK_NIGHTLY=1
import { describe, expect, it } from 'vitest';
import {
  ALL,
  FINDINGS,
  N,
  PEER_CHANNEL,
  SEEDS,
  STEPS,
  type Sweep,
  type Variant,
  clean,
  neuterLog,
  observed,
  run,
  sweep,
  sweeps,
} from './generation-cut.model.support';

const NIGHTLY =
  (globalThis as { process?: { env: Record<string, string | undefined> } })
    .process?.env?.['MMSTACK_NIGHTLY'] === '1';

if (NIGHTLY) {
  describe('generation cut: properties (r9: positional arrays in the T1 domain, the NO-PERSIST replica as default; r8 ledger liveness; honest stamping on top of D-a′/D-b′ and D-a..D-f)', () => {
    const s = (): Sweep => sweep('base', {}, SEEDS, STEPS);
    it('T1 STRUCTURAL (D-a′) + differential under every SELECTING fold (default, custom selecting) with presence-preserving equality', () => {
      // scope: the seed vs its source at every reaper/consensus cut; migration/rollback = supplied value,
      // default-fold differential only. Synthesizing folds are the declared residual (next property).
      clean(s(), 'T1', 'T1-diff');
      expect(N(s(), 'cut:reaper') + N(s(), 'cut:consensus')).toBeGreaterThan(
        1000,
      );
    }, 300_000);
    it('T1-POSITIONAL (r9, PROVEN): the REAL positional fold is PATH-CLOSED (L1: every key/index of its output is held by a live sibling value) and never covers a tombstone D-a′ drops (L2); materialization under it is identical before/after every reaper/consensus cut (asserted, unit-mode arrays); INDEX-mode registers below arrays are the reported contrast', () => {
      // scope: array-valued registers written as units (the downstream application's `arrays: 'unit'`) with `prev` as the
      // sync layer carries it, under the explicit `positional` policy AND the no-policy default
      // (`noPolicyFold`, whose departures are `T1-diff`); index-mode sources are `T1-index` (reported)
      clean(s(), 'T1-positional', 'positional-closure', 'T1-diff', 'T1');
      neuterLog['T1-positional (base, 600 seeds)'] =
        `${s().failing.get('T1-positional') ?? 0} seeds; positional-closure ${s().failing.get('positional-closure') ?? 0}; T1-index (contrast) ${s().failing.get('T1-index') ?? 0} seeds; array registers at cuts ${N(s(), 'posArrayRegisters')}, multi-sibling folds ${N(s(), 'posFolds')}, synthesized ${N(s(), 'posSynth')}; cuts unit-mode ${N(s(), 'cutsUnitMode')} (with arrays ${N(s(), 'cutsUnitArrays')}), index-mode ${N(s(), 'cutsIndexMode')}; array writes ${N(s(), 'arrayWrites')} (slot edits ${N(s(), 'arraySlotEdits')}, resizes ${N(s(), 'arrayResizes')}, moves ${N(s(), 'arrayMoves')}, index ops ${N(s(), 'arrayIndexOps')}, skipped ${N(s(), 'arraySkippedUnwireable')})`;
      expect(N(s(), 'posSynth')).toBeGreaterThan(0);
      expect(N(s(), 'cutsUnitArrays')).toBeGreaterThan(0);
    }, 300_000);
    it('T1 RESIDUAL (declared, REPORTED not asserted): synthesizing folds (`preserve`, clear→delete) may un-mask at a cut; replicas running them keep every other property', () => {
      const r = sweep('residual', { residual: true }, 300, STEPS);
      clean(r, ...ALL); // every asserted class, incl. T1 structural and the selecting differential
      neuterLog['T1-residual (base, 600 seeds)'] =
        `${s().failing.get('T1-residual') ?? 0} seeds, ${N(s(), 'v:T1-residual')} cuts: ${s().first.get('T1-residual') ?? '-'}`;
      neuterLog['T1-residual (residual replicas, 300 seeds)'] =
        `${r.failing.get('T1-residual') ?? 0} seeds, ${N(r, 'v:T1-residual')} cuts`;
    }, 300_000);
    it('D-a′: `preserve` sees no departure (T1-preserve empty, every class empty); both new clauses decide registers at random', () => {
      clean(s(), ...ALL); // T1-preserve empty, and every other class with it
      neuterLog['d-a′ reach'] =
        `keptMultiLive ${N(s(), 'keptMultiLive')} (${N(s(), 'seeds:keptMultiLive')} seeds), droppedClearMasked ${N(s(), 'droppedClearMasked')} (${N(s(), 'seeds:droppedClearMasked')} seeds)`;
      expect(N(s(), 'seeds:keptMultiLive')).toBeGreaterThanOrEqual(5); // natural rate (r4 13, r5 8 seeds); pinned
      expect(N(s(), 'seeds:droppedClearMasked')).toBeGreaterThanOrEqual(20);
    }, 300_000);
    it('causal replay order: the replay order extends the cite relation inside the tail; every replica admission decision is the real admitLocal', () => {
      clean(s(), 'replay-order', 'admitLocal', 'gap');
      neuterLog['reach:replayCrossCites'] = String(N(s(), 'replayCrossCites'));
    }, 300_000);
    it('below-max delivery: a transport that delivers one origin out of order costs a snapshot, never an envelope; every class stays clean', () => {
      const r = sweep('reorder', { reorder: true }, 300, STEPS);
      clean(r, ...ALL);
      expect(N(r, 'reorders')).toBeGreaterThan(100);
      expect(N(r, 'gapDeliveries')).toBeGreaterThan(50);
      expect(N(r, 'gapResync')).toBe(N(r, 'gapDeliveries'));
    }, 300_000);
    it('T2a: every replay pre-check equals the D-f oracle, both directions (the final outcome may still be a Conflict by authority or relay refusal)', () => {
      clean(s(), 'T2a', 'T2a-gc', 'precut');
      expect(N(s(), 'applied')).toBeGreaterThan(1000);
      expect(N(s(), 'seeds:reachF2a')).toBeGreaterThanOrEqual(20);
      expect(N(s(), 'seeds:reachF7')).toBeGreaterThanOrEqual(20);
    }, 300_000);
    it('T2b D3″: relay maxEpoch exact; client floors exact after every installation', () => {
      clean(s(), 'T2b');
      expect(N(s(), 'seeds:reachF4')).toBeGreaterThanOrEqual(20);
    }, 300_000);
    it('T2c fence + D-d welcomes: no other-generation ingest; stale and older-than-traffic welcomes ignored; welcome content = the cut record; every envelope wire-valid; replicas equal their generation op set', () => {
      clean(
        s(),
        'T2c',
        'converge',
        'welcome',
        'welcome-order',
        'peer-retain',
        'wire',
      );
      expect(N(s(), 'echoDeduplicated')).toBeGreaterThan(100); // deduplicated echoes advance seq
      expect(N(s(), 'peerReingested')).toBeGreaterThan(20); // and peer copies survive snapshot installs
      expect(N(s(), 'welcomeOlderThanTraffic')).toBeGreaterThan(5);
      expect(N(s(), 'seeds:welcomeStale')).toBeGreaterThan(100);
      expect(N(s(), 'installSame')).toBeGreaterThan(100);
    }, 300_000);
    it('D6′ (D-b, D-b″): per-cite engine coverage; HONEST STAMPING — no fresh write cites peer-only evidence and none is ever refused (D6-fresh, asserted 0); every relay refusal is justified and lands in Conflict; the tripwire misses nothing (the refusal machinery at random: n42)', () => {
      clean(
        s(),
        'D6-engine',
        'D6-refusal',
        'D6-drop',
        'D6-visible',
        'D6-live',
        'D6-fresh',
        'stamp-discipline',
        'tripwire',
      );
      expect(N(s(), 'freshRefused')).toBe(0); // unreachable, 0 in 600 seeds
      // ONE gate for every envelope — fresh, re-authored and replayed writes all pass through it
      expect(N(s(), 'gate:fresh')).toBeGreaterThan(5000);
      expect(N(s(), 'gate:reauthor')).toBeGreaterThan(50);
      expect(N(s(), 'gate:replay')).toBeGreaterThan(1000);
      expect(N(s(), 'peerCopies')).toBeGreaterThan(1000); // replicas still FOLD peer copies, never cite them
      // the accepted ghost-route residual (REPORTED, never asserted — see FINDINGS) has two
      // routes: a LOST refusal reply, which the specified driver never loses (`ignoreDrop` is a variant;
      // carried by its pin), and the ghost's stale-stamped hole filler admitted after a cut (an A1
      // violator: one origin's stamps ran backwards), which the base sweep reaches once budget cuts
      // are frequent (D11 counts lone clears). Either way the author lands a Conflict.
      // per seed: `failing` counts seeds, so the identity counts seeds too
      expect(N(s(), 'seeds:freshRefusedResidual')).toBe(
        s().failing.get('D6-residual') ?? 0,
      );
      expect(N(s(), 'freshRefusedResidual')).toBeGreaterThanOrEqual(
        N(s(), 'seeds:freshRefusedResidual'),
      );
      expect(N(s(), 'reauthorAdmitted')).toBeGreaterThan(20);
      neuterLog['D6-fresh (base, 600 seeds)'] =
        `${s().failing.get('D6-fresh') ?? 0} seeds; D6-residual (the ghost route, reported) ${s().failing.get('D6-residual') ?? 0} seeds / ${N(s(), 'freshRefusedResidual')} refusals; relay refusals of any kind ${N(s(), 'relayRefusals')}; peerRefusedRetained ${N(s(), 'peerRefusedRetained')} (an out-of-production residual, reported)`;
    }, 300_000);
    it('T3: ledger of acknowledged EFFECTS (live, before/after every cut, every recovery); never twice at the relay; one application invocation per intent per fold lifetime; never lost across crash points and reboots', () => {
      clean(
        s(),
        'T3',
        'T3-double',
        'T3-order',
        'T3-apply',
        'ledger',
        'ledger-discharge',
        'T3-resurrect',
        'crash',
        'recovery',
      );
      expect(N(s(), 'trimmed')).toBeGreaterThan(300);
      expect(N(s(), 'crashes')).toBeGreaterThan(300);
      expect(N(s(), 'relayCrashes')).toBeGreaterThan(100);
      expect(N(s(), 'seeds:reboots')).toBeGreaterThan(100);
      expect(N(s(), 'reloadMidReplay')).toBeGreaterThan(30);
      expect(N(s(), 'cutDuringReplay')).toBeGreaterThan(30);
    }, 300_000);
    it('liveness: the D11 count (droppable by the D-a′ rule) is within budget after every step', () => {
      clean(s(), 'liveness');
      expect(N(s(), 'budgetCuts')).toBeGreaterThan(20);
    }, 300_000);
    it('D-c consensus as a ready state: zero conflicts created for ready members; joins, leaves, writes and budget cuts between pressing and the cut', () => {
      clean(s(), 'consensus');
      expect(N(s(), 'seeds:cut:consensus')).toBeGreaterThan(50);
      expect(N(s(), 'joins') + N(s(), 'leaves')).toBeGreaterThan(200);
      expect(N(s(), 'seeds:budgetCutDuringCensus')).toBeGreaterThan(0);
    }, 300_000);
    it('compaction within each generation: U/C twins unobservable (materialization, stamps, maxEpoch, admission answers)', () => {
      clean(s(), 'compaction');
    }, 300_000);
    it('r9 REPLICA VARIANTS: the base runs the NO-PERSIST replica (no registers, no seq knowledge, no admission evidence; a restart continues its origin, re-applies its pending writes, asks for a snapshot without seq and sends nothing before that welcome installs); the OLD persisting replica, 600 seeds, keeps every asserted class empty too; `T3-recrash` asserted in both', () => {
      const p = sweep(
        'persisting replica',
        { persistRegisters: true },
        SEEDS,
        STEPS,
      );
      clean(s(), ...ALL);
      clean(p, ...ALL);
      expect(N(s(), 'restartsNoRegisters')).toBeGreaterThan(1000);
      expect(N(s(), 'installAfterRestart')).toBeGreaterThan(1000);
      expect(N(s(), 'replayWaitsForInstall')).toBeGreaterThan(0);
      expect(N(p, 'restartsNoRegisters')).toBe(0);
      neuterLog['replica variants'] =
        `no-persist (base): restarts ${N(s(), 'restartsNoRegisters')}, installs after restart ${N(s(), 'installAfterRestart')}, replays waiting for the install ${N(s(), 'replayWaitsForInstall')}, T3-recrash ${s().failing.get('T3-recrash') ?? 0}/${SEEDS}, kept-admitted ${N(s(), 'recrashKept')}; persisting: T3-recrash ${p.failing.get('T3-recrash') ?? 0}/${SEEDS}, T1-residual ${p.failing.get('T1-residual') ?? 0}`;
    }, 300_000);
  });

  describe('generation cut: teeth (each neuter observable at random)', () => {
    const T = 150;
    const look = (cls: string) => (c: string) => c === cls;
    // r7: honest stamping leaves NO relay refusal at random (0 in 600 base seeds), so every
    // neuter of the refusal path (n23, n25, n30, n37) and n40 (whose early cite names a peer-held dot)
    // rides the ADVERSARIAL channel `citePeer` (n42); alone each is 0/600 — stated in the log
    const teeth: [string, Variant, string, ((c: string) => boolean)?][] = [
      ['n2 no receipts', { noReceipts: true }, 'T3-double', look('T3-double')],
      [
        'n3′ relay keeps its whole baseline table',
        { carryBaselines: true },
        'T2b',
      ],
      [
        'n4 relay-only fence',
        { noReplicaFence: true },
        'converge',
        look('converge'),
      ],
      ['n5′ seed keeps covered siblings', { keepCovered: true }, 'T1'],
      [
        'n6′ seed drops set-free registers over a live descendant (the seed departs from D-a′; the semantic cost is citability, pinned)',
        { noDescendantRule: true },
        'T1',
      ],
      ['n7 hard budget not enforced', { noBudget: true }, 'liveness'],
      [
        'n8 receipts not checkpointed (then the recovered relay becomes THE relay)',
        { checkpointNoReceipts: true },
        'recovery',
      ],
      ['n9 no pre-check', { noPrecheck: true }, 'D6-engine', () => false],
      [
        'n10 D9 off',
        { authorDuringRebase: true },
        'T3-order',
        look('T3-order'),
      ],
      [
        'n11′ unfloored exemption',
        { unflooredExempt: true },
        'T2a',
        look('T2a'),
      ],
      [
        'n12 drop effect-bearing tombstones (r2 literal D4′)',
        { dropEffectTombstones: true },
        'T1',
      ],
      [
        'n12′ r3 WINNER-BASED keep rule (killed by D-a)',
        { materializerKeep: true },
        'T1',
      ],
      [
        'n13a checkpoint without the frozen extent (relay crash makes it authoritative)',
        { checkpointNoExtent: true },
        'recovery',
      ],
      [
        'n13b checkpoint without the exemption floors',
        { checkpointNoFloors: true },
        'recovery',
      ],
      ['n14 no frozen extent', { noExtent: true }, 'T2a-gc', look('T2a-gc')],
      ['n16 seed without baselines', { noSeedBaselines: true }, 'T1'],
      [
        'n18 welcome installation persisted in stages (new registers + old outbox)',
        { nonAtomicInstall: true },
        'crash',
        look('crash'),
      ],
      [
        'n19 replay persisted in stages',
        { nonAtomicReplay: true },
        'T3',
        look('T3'),
      ],
      [
        'n20 eager collection at the relay, across generations',
        { eagerSettle: true },
        'compaction',
        look('compaction'),
      ],
      [
        'n21 stale welcomes installed',
        { acceptStale: true },
        'crash',
        look('crash'),
      ],
      // n22 (a reload forgets client floors) is PINNED: it needs an own bumped sibling superseded by a
      // non-carrying write and collected on the C twin before a reload — 0/600 at random
      // refused holes replay only if the refusal reply is lost (refusals land in Conflict otherwise)
      [
        'n23 the KILLED first-stamp boundary (with lost refusal replies) (n42 channel)',
        { firstStampBoundary: true, ignoreDrop: true, citePeer: true },
        'T2a',
        look('T2a'),
      ],
      [
        'n25 the author ignores a relay refusal (n42 channel)',
        { ignoreDrop: true, citePeer: true },
        'D6-drop',
        look('D6-drop'),
      ],
      [
        'n26 installation re-applies admitted own writes',
        { reapplyAdmitted: true },
        'converge',
        look('converge'),
      ],
      // n27 (the relay forgets refusals, D-b′ off) is PINNED (the D-b′ pin): 2/600 before the r5 driver
      // change, 0/600 after (the wire-valid multi-op filter shifted the RNG) — it needs a network
      // duplicate of a refused envelope redelivered AFTER the relay acquired the missing evidence
      [
        'n28 r4 literal D-a: drop multi-live set-free registers',
        { dropMultiLive: true },
        'T1-preserve',
        look('T1-preserve'),
      ],
      [
        'n29 r4 literal D-a: keep clear-only contained registers',
        { clearMasks: true },
        'T1',
        look('T1'),
      ],
      [
        'n30 silent duplicate refusal (r4.1 fast path): a refusal unpersisted at a crash is never re-learned (n42 channel)',
        { silentRefusals: true, citePeer: true },
        'D6-drop',
        look('D6-drop'),
      ],
      // n33 (the client record omits the generation record fields) is PINNED: 0/1200 at random — it needs
      // a reload mid-replay, a replay step BEFORE the requested welcome re-installs the fields, and a cite
      // answered only by the extent or wrongly by a newer same-origin sibling
      [
        'n34 a same-generation snapshot older than ingested traffic is installed',
        { acceptOlderSnapshot: true },
        'welcome-order',
        look('welcome-order'),
      ],
      [
        'n35 a replica re-applies a duplicate delivery of the SAME envelope (invisible to an identity set)',
        { noReplicaDedup: true },
        'T3-apply',
        look('T3-apply'),
      ],
      [
        'n31 data loss: an admitted envelope is not ingested (admission, receipt, journal kept)',
        { omitIngest: true },
        'ledger',
        look('ledger'),
      ],
      [
        'n32 data loss: a retained value is corrupted (accounting kept)',
        { corruptIngest: true },
        'ledger',
        look('ledger'),
      ],
      [
        'n36 suppression loss: an admitted envelope is ingested without its cites (watermark lost; sibling, admission, receipt, journal kept)',
        { dropWater: true },
        'ledger',
        look('ledger'),
      ],
      [
        'n37 no durable rehydration-owed flag: a rehydrate welcome rejected as stale is never retried (n42 channel)',
        { noOwed: true, citePeer: true },
        'D6-live',
        look('D6-live'),
      ],
      // n38 (a deduplicated relay echo teaches no seq — r5 order) is PINNED (the Q4 pin): 2/600 at
      // random before the per-commit budget shifted the RNG, 0/600 after — it needs a peer copy, its
      // deduplicated echo, AND a same-generation snapshot queued in between delivered with no later
      // relay-sequenced ingress to that replica
      [
        'n38b peer-held envelopes are not re-ingested after a snapshot install',
        { noPeerRetain: true },
        'peer-retain',
        look('peer-retain'),
      ],
      [
        'n41 the ready flag is not re-sent when the outbox fills (press, write, the census completes)',
        { silentFill: true },
        'consensus',
        look('consensus'),
      ],
      [
        'n40 r5 admission: fresh writes skip the citation gate (harness-only intent test) (n42 channel)',
        { ungatedFresh: true, citePeer: true },
        'T3-resurrect',
        look('T3-resurrect'),
      ],
      [
        'n43 excess watermark at a commit: water raised over an acked uncited sibling on both twins (sibling + accounting kept) — acked effect hidden',
        { excessWatermark: true },
        'ledger',
        look('ledger'),
      ],
      [
        'n44 a NON-path-closed array merge in the oracle fold (merge = ancestor `prev`): the closure lemmas must fail',
        { ancestorMerge: true },
        'positional-closure',
        look('positional-closure'),
      ],
      [
        'n43b excess watermark just before a reaper/consensus cut, after the last check — the cut must not discharge the hidden effect',
        { excessWatermarkAtCut: true },
        'ledger-discharge',
        look('ledger-discharge'),
      ],
      [
        'n43c register removed just before a reaper/consensus cut, after the last check (both twins; admission, receipts, ledger kept) — the cut must not discharge the lost effect',
        { dropRegisterAtCut: true },
        'ledger-discharge',
        look('ledger-discharge'),
      ],
      [
        'n45 the pre-receipt-union trim: exact membership per (origin, instance, version) — a replay receipted under its own instance escapes it after a crash and a second cut',
        { trimPerInstance: true },
        'T3-recrash',
        look('T3-recrash'),
      ],
    ];
    for (const [label, variant, cls, stopOn] of teeth) {
      it(`${label} ⇒ ${cls}`, () => {
        const seeds =
          label.startsWith('n20') ||
          label.startsWith('n22') ||
          label.startsWith('n23') ||
          label.startsWith('n27') ||
          label.startsWith('n28') ||
          label.startsWith('n34') ||
          label.startsWith('n37') ||
          label.startsWith('n40') ||
          label.startsWith('n41') ||
          label.startsWith('n45')
            ? 600
            : T;
        const x = sweep(label, variant, seeds, STEPS, stopOn);
        neuterLog[label] =
          `${x.failing.get(cls) ?? 0}/${seeds}: ${observed(x, cls)}`;
      }, 120_000);
    }
    it('below-max delivery neuter: a below-max relay delivery dropped silently (no snapshot owed) loses the envelope for good ⇒ `gap`', () => {
      const r = sweep(
        'gapDrops',
        { reorder: true, gapDrops: true },
        300,
        STEPS,
        () => false,
      );
      neuterLog['below-max delivery dropped silently'] = observed(r, 'gap');
    }, 300_000);
    it('record without admission evidence: the client record holds none; a rebooted replica takes it from its welcome and, under one origin with nothing sent before that welcome, stamps no uncovered cite (`D6-engine` clean over the base seeds, reboots reached)', () => {
      const r = sweep('base', {}, SEEDS, STEPS);
      clean(r, 'D6-engine');
      expect(N(r, 'seeds:reboots')).toBeGreaterThan(100);
      expect(N(r, 'restartsNoRegisters')).toBeGreaterThan(1000);
      neuterLog['record without admission evidence'] =
        `record (no admission evidence): reboots in ${N(r, 'seeds:reboots')}/${SEEDS} seeds, D6-engine ${r.failing.get('D6-engine') ?? 0}`;
    }, 300_000);
    it('n9: the specified relay tripwire catches EVERY uncovered replayed cite (per cite)', () => {
      const x = sweep(
        'n9 no pre-check',
        { noPrecheck: true },
        T,
        STEPS,
        () => false,
      );
      expect(N(x, 'tripwireCaught')).toBeGreaterThan(0);
      expect(N(x, 'tripwireMiss')).toBe(0);
      expect(x.failing.get('tripwire') ?? 0).toBe(0);
      neuterLog['n9 tripwire'] =
        `caught ${N(x, 'tripwireCaught')} missed ${N(x, 'tripwireMiss')}`;
    }, 120_000);
    it("n39: a DISHONEST ready (C declares ready with a tail) ⇒ consensus cuts fire anyway, C's tail replays under D5′ and its conflicts are COUNTED; convergence, T1, T2, T3 and every other class stay intact", () => {
      const x = sweep(
        'n39 dishonest ready',
        { dishonestReady: true },
        300,
        STEPS,
        (c) => (c !== 'consensus' ? !FINDINGS.has(c) : false),
      );
      clean(x, ...ALL.filter((c) => c !== 'consensus'));
      neuterLog['n39 dishonest ready'] =
        `consensus ${x.failing.get('consensus') ?? 0}/300 seeds (leaked intents ${N(x, 'censusLeaked')}: conflicts ${N(x, 'censusLeak:conflicts')}, replayed and admitted otherwise); ${observed(x, 'consensus')}`;
      expect(N(x, 'censusLeaked')).toBeGreaterThan(0);
    }, 120_000);
    it('n42: fresh writes cite PEER-HELD dots (r6 stamping) ⇒ D6-fresh fails at random; every such refusal is REPLIED, lands in Conflict and is rehydrated (also across crashes); convergence, T1, T2, T3 and every other class stay intact — the adversarial channel degrades to conflicts, never divergence', () => {
      const x = sweep(
        'n42 cite peer-held dots',
        { citePeer: true },
        SEEDS,
        STEPS,
        (c) => (PEER_CHANNEL.includes(c) ? false : !FINDINGS.has(c)),
      );
      clean(x, ...ALL.filter((c) => !PEER_CHANNEL.includes(c)));
      // D6-residual is REPORTED (FINDINGS): the ghost route reaches it here as in base
      observed(x, 'stamp-discipline');
      // the refusal machinery (D-b, D-b″) at random lives here since honest stamping (r6 asserted it in base)
      expect(N(x, 'refusalConflicts')).toBe(
        N(x, 'refusalReplies') - N(x, 'refusalDuplicates'),
      );
      expect(N(x, 'seeds:refusalConflicts')).toBeGreaterThan(50);
      expect(N(x, 'seeds:crashAfterRefusal')).toBeGreaterThan(20); // D-b″ crash point reached
      expect(N(x, 'seeds:refusalRelearned')).toBeGreaterThan(20); // and the refusal re-learned on resend
      expect(N(x, 'rehydrateRetries')).toBeGreaterThan(5); // rejected rehydrates were re-requested
      expect(N(x, 'rehydrateCompleted')).toBeGreaterThan(100);
      expect(N(x, 'gateRefused:fresh')).toBeLessThan(N(x, 'gate:fresh') / 10);
      neuterLog['n42 cite peer-held dots'] =
        `D6-fresh ${x.failing.get('D6-fresh') ?? 0}/${SEEDS} seeds (${N(x, 'freshRefused')} fresh refusals, every one a Conflict: replies ${N(x, 'refusalReplies')} = conflicts ${N(x, 'refusalConflicts')} + duplicates ${N(x, 'refusalDuplicates')}); peerRefusedRetained ${N(x, 'peerRefusedRetained')} (R17-2, reported); ${observed(x, 'D6-fresh')}`;
    }, 300_000);
    it('n43b under the r7 ledger (the liveness check off): the hidden effect is discharged as `dropped` and the seed omits it — what every other class sees at random (the Q3 gap, reported)', () => {
      const on = sweep(
        'n43b excess watermark just before a reaper/consensus cut, after the last check — the cut must not discharge the hidden effect',
        { excessWatermarkAtCut: true },
        T,
        STEPS,
        look('ledger-discharge'),
      );
      expect(N(on, 'excessSeedOmits')).toBe(N(on, 'excessAtCut')); // the seed omits every hidden value
      expect(N(on, 'excessDropped')).toBeGreaterThan(0);
      // per seed under the r7 ledger: a run whose only hidden effects sat in DROPPED registers fails
      // NOTHING (every class of ALL silent) — the corruption accepted as a structural discharge
      let silent = 0;
      let dropped = 0;
      const failing: Record<string, number> = {};
      for (let seed = 0; seed < T; seed++) {
        const w = run(seed, STEPS, {
          excessWatermarkAtCut: true,
          r7Ledger: true,
        });
        for (const c of w.violations.keys()) failing[c] = (failing[c] ?? 0) + 1;
        if (!w.n['excessDropped']) continue;
        dropped += 1;
        if (
          !w.n['excessKept'] &&
          ![...w.violations.keys()].some((c) => !FINDINGS.has(c))
        )
          silent += 1;
      }
      expect(failing['ledger-discharge'] ?? 0).toBe(0); // off: never named as a discharge
      expect(silent).toBeGreaterThan(0);
      neuterLog['n43b r7 ledger'] =
        `the liveness check on: hidden at ${N(on, 'excessAtCut')} cuts (dropped register ${N(on, 'excessDropped')}, kept ${N(on, 'excessKept')}), seed omits ${N(on, 'excessSeedOmits')}; the liveness check off: ${dropped}/${T} seeds hid a dropped register, ${silent} of them fail NO class; classes failing ${JSON.stringify(failing)}`;
    }, 120_000);
    it('n43c: the removed register is named on the cut SOURCE (`ledger`) and its records are refused discharge (`ledger-discharge`); the seed omits every removed value; under the r7 ledger nothing names the discharge', () => {
      const on = sweep(
        'n43c register removed just before a reaper/consensus cut, after the last check (both twins; admission, receipts, ledger kept) — the cut must not discharge the lost effect',
        { dropRegisterAtCut: true },
        T,
        STEPS,
        look('ledger-discharge'),
      );
      expect(N(on, 'dropAtCut')).toBeGreaterThan(0);
      expect(N(on, 'dropSeedOmits')).toBe(N(on, 'dropAtCut')); // the seed omits every removed value
      observed(on, 'ledger');
      observed(on, 'ledger-discharge');
      let silent = 0;
      let hit = 0;
      const failing: Record<string, number> = {};
      for (let seed = 0; seed < T; seed++) {
        const w = run(seed, STEPS, { dropRegisterAtCut: true, r7Ledger: true });
        for (const c of w.violations.keys()) failing[c] = (failing[c] ?? 0) + 1;
        if (!w.n['dropAtCut']) continue;
        hit += 1;
        if (![...w.violations.keys()].some((c) => !FINDINGS.has(c)))
          silent += 1;
      }
      expect(failing['ledger-discharge'] ?? 0).toBe(0); // off: never named as a discharge
      neuterLog['n43c'] =
        `the retention check on: ledger ${on.failing.get('ledger') ?? 0}/${T}, ledger-discharge ${on.failing.get('ledger-discharge') ?? 0}/${T}; removed at ${N(on, 'dropAtCut')} cuts, seed omits ${N(on, 'dropSeedOmits')}; r7 ledger: ${hit}/${T} seeds removed a register, ${silent} of them fail NO class; classes failing ${JSON.stringify(failing)}`;
    }, 120_000);
    it('n44 (r9): under a non-path-closed array merge L1 fails at random (600 seeds, never stopping); the materialization departure it enables needs a dropped index-mode delete inside the invented key — PINNED (oracle unit test "n44 shape"), reported here', () => {
      // reason: a T1 departure needs two live array sets whose `prev` holds a key at a slot neither
      // value holds AND a lone index-mode delete exactly there — L1 alone is the random tooth
      const x = sweep(
        'n44 full',
        { ancestorMerge: true },
        600,
        STEPS,
        () => false,
      );
      observed(x, 'positional-closure');
      neuterLog['n44 full'] =
        `positional-closure ${x.failing.get('positional-closure') ?? 0}/600, T1-positional ${x.failing.get('T1-positional') ?? 0}/600 (${x.first.get('T1-positional') ?? '-'}), T1-index ${x.failing.get('T1-index') ?? 0}/600 (${x.first.get('T1-index') ?? '-'})`;
    }, 300_000);
    it('n17 (demonstration, not a D11 violation): the OLD metric — every lone tombstone counted — storms', () => {
      const x = sweep(
        'n17',
        { countAllLone: true },
        T,
        STEPS,
        look('liveness'),
      );
      neuterLog['n17'] =
        `${x.failing.get('liveness') ?? 0}/${T}: ${observed(x, 'liveness')}`;
    }, 120_000);
    it('report', { timeout: 300_000 }, () => {
      const before = sweep(
        'r4-no-scenarios',
        { noScenarios: true },
        200,
        STEPS,
      );
      neuterLog['reach-without-scenarios'] =
        `a cite held only by the frozen extent ${N(before, 'seeds:reachF2a')}, a replay admitted on a retained baseline ${N(before, 'seeds:reachF4')}, a pre-cut cite of a dropped dot ${N(before, 'seeds:reachF7')}, refusals ${N(before, 'seeds:refusalConflicts')} (of 200 seeds)`;
      const counts = Object.fromEntries(
        [...sweeps].map(([k, v]) => [
          k,
          { ms: v.ms, failing: Object.fromEntries(v.failing) },
        ]),
      );
      console.log(
        JSON.stringify(
          { neuters: neuterLog, sweeps: counts, base: sweeps.get('base')?.n },
          null,
          1,
        ),
      );
    });
  });
} else {
  it.skip('nightly only, takes about eight minutes: MMSTACK_NIGHTLY=1 nx run mesh:test-model-nightly', () =>
    undefined);
}
