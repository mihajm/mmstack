// the long sweeps and kill tables of session-journal.model.spec.ts; they run only with MMSTACK_NIGHTLY=1
import { type Cfg } from './testing/session-journal-model';
import {
  ALL,
  C4I_COUNTS,
  C4J_COUNTS,
  C4J_KILLS,
  CLEARING_LAWS,
  CLEARING_MIN,
  CLEARING_REACH,
  CONFLICT_CHOICES,
  DEFENSE,
  DEFENSE_REACH,
  FLOOR_KILLS,
  FLOOR_THIN,
  KILLS,
  NOT_SEPARATED,
  type Probe,
  REACH,
  SEND_CHECKS,
  UNDER_FLAG,
  World,
  ackedApi,
  apiTrace,
  beforeWelcome,
  citeOutcomes,
  clearingLaws,
  clearingProbes,
  collect,
  conflictOrder,
  conflictsCleared,
  conflictsEnumerated,
  counted,
  differential,
  flaggedSweep,
  floorsEnumerated,
  leftAlone,
  lostSeedParking,
  mintContext,
  probeOf,
  probes,
  readiness,
  recovery,
  refusedWaiters,
  relayEpochLaws,
  seedLaws,
  seedSubsumesUnstored,
  run,
  shapes,
  supersedesHeld,
  sweep,
  tally,
  verdictsOutOfWriteOrder,
  waitedProbes,
} from './session-journal.model.support';

const NIGHTLY =
  (globalThis as { process?: { env: Record<string, string | undefined> } })
    .process?.env?.['MMSTACK_NIGHTLY'] === '1';

if (NIGHTLY) {
  describe('MODEL journaled client: what reaches the relay', () => {
    it('every send-side property holds over random schedules and a crash at every step', () => {
      const s = sweep({}, SEND_CHECKS);
      expect(s.examples).toEqual([]);
    }, 900000);
  });

  describe('MODEL journaled client: every law over random schedules', () => {
    // writes (bumped, schema-failing), releases, appends that land or fail, relay steps, durability, releases and
    // crashes, deliveries, peer writes, replay and discard cuts, new lineages, drops, reconnects, answers, waits,
    // presses, compactions (some failing, some without prune), clears, crashes that keep or lose the in-flight
    // batch and keep or close the old connection, loads, unreadable reads, hooks that throw or write
    it('every property holds with one origin per journal, and the generator reaches every listed behavior', () => {
      const s = sweep({}, [...ALL, shapes]);
      expect(s.examples).toEqual([]);
      expect(REACH.filter((x) => !s.reached.has(x))).toEqual([]);
    }, 1800000);
    // DEFENSE, outside the rules: a relay that drops an ordinary write `schema` (a faithful relay never
    // does). The client's handling of that drop stays as a defense: every property holds and it is reached
    it('when the relay drops an ordinary write schema (a defense) every property holds, and the client handling of that drop is reached', () => {
      const s = sweep(DEFENSE, [...ALL, shapes]);
      expect(s.examples).toEqual([]);
      expect(DEFENSE_REACH.filter((x) => !s.reached.has(x))).toEqual([]);
    }, 1800000);
    // a reboot under a new origin does not displace the old origin's connection, so a crashed boot's buffered copy may
    // be admitted after the reboot's copy was judged: only the two laws that rest on one origin per journal may break
    // (the schedule that breaks both is pinned), and the two content laws in a run that kept a connection across an
    // upgrade
    it('with a fresh origin per boot every property holds except the terminal and verdict laws, and the content laws only where a connection was kept across an upgrade', () => {
      const s = flaggedSweep({ freshOriginPerBoot: true }, ALL);
      expect(s.outside).toEqual([]);
    }, 1800000);
    // with displacement a write is handed over again only where its earlier copy cannot be admitted, so a duplicate
    // answer needs a relay that keeps a displaced connection; without displacement a crashed boot's buffered copy may
    // be admitted after the reboot's copy was judged, so the two laws that rest on displacement may break (the
    // schedule that breaks both is pinned); where the trace kept a connection across an upgrade an old seed's copy may
    // be admitted after an upgraded boot superseded it in the same instance, so the two content laws may break too
    // (review r5's T07c, pinned); the sweep reaches such a run
    it('when the relay keeps a displaced connection every property holds except the terminal and verdict laws, and the content laws only where a connection was kept across an upgrade; a duplicate answer, a connection kept across an upgrade and an old seed copy taken after an upgraded seed raised the room are reached', () => {
      const s = flaggedSweep({ relayKeepsDisplaced: true }, [...ALL, shapes]);
      expect(s.outside).toEqual([]);
      expect(s.reached.has('out:duplicate')).toBe(true);
      expect(s.reached.has('conn:keptAcrossUpgrade')).toBe(true);
      expect(s.reached.has('seed:staleCopyAfterRaise')).toBe(true);
    }, 1800000);
  });

  describe('MODEL journaled client: changed rules an honest client does not separate from the model', () => {
    it.each(NOT_SEPARATED)(
      '%s: breaks no law',
      (_, cfg) => {
        const broken = new Set<string>();
        const note = (p: Probe) => {
          for (const law of p.broken.keys()) broken.add(law);
        };
        for (let s = 1; s <= 20; s++) note(run(cfg, s * 7919, ALL));
        for (const o of [29, 30, 31, 32])
          for (let s = 1; s <= 5; s++)
            note(run(cfg, s * 15485863 + o, ALL, { force: o }));
        expect([...broken]).toEqual([]);
      },
      120000,
    );
  });

  describe('MODEL journaled client: each neutered rule breaks a named property', () => {
    it.each(KILLS)(
      '%s',
      (_, cfg, law) => {
        let broken = '';
        for (const p of probes(cfg, ALL, 150, 6))
          if (p.broken.has(law)) {
            broken = law;
            break;
          }
        expect(broken).toBe(law);
      },
      900000,
    );
  });

  describe('MODEL journaled client: each floors mutant dies on a law read at the relay', () => {
    it.each(FLOOR_KILLS)(
      '%s (%#)',
      (_, cfg, law, count, fixed) => {
        let n = 0;
        for (const p of probes(cfg, [relayEpochLaws], 150, 6))
          if (p.broken.has(law)) n++;
        let m = 0;
        for (const p of floorsEnumerated(cfg, [relayEpochLaws]))
          if (p.broken.has(law)) m++;
        expect([n, m]).toEqual([count, fixed]);
        if (!FLOOR_THIN[cfg.mutant as string])
          expect(n + m).toBeGreaterThanOrEqual(20);
      },
      900000,
    );
  });

  describe('MODEL journaled client: the state kept compact at every group', () => {
    it('under the flag every property holds over the faithful sweep, with its seeds and steps, and the generator reaches every listed behavior', () => {
      const s = sweep({ compactAtEveryGroup: true }, [...ALL, shapes]);
      expect(REACH.filter((x) => !s.reached.has(x))).toEqual([]);
      expect(s.examples).toEqual([]);
    }, 1800000);
  });

  describe('MODEL journaled client: the sweeps of the old stub, which releases before a welcome', () => {
    // BROKEN ENVIRONMENT: the old stub released an admitted envelope to every open connection, joined or not; the
    // client's drop of an envelope before its connection's welcome is enough: every property holds
    it('with the old stub that releases to every open connection every property holds (the client drops what arrives before its welcome), and such a frame is reached', () => {
      let early = 0;
      function* marked() {
        for (const p of probes({ relayBroadcastsToAll: true }, ALL, 150, 6)) {
          if (beforeWelcome(p.w)) early++;
          yield p;
        }
      }
      const s = collect(marked());
      expect(s.examples).toEqual([]);
      // 899 before a clearing session kept its connection: a clearing session keeps its connection up, so seed 736467 takes a peer
      // frame there before any welcome
      expect(early).toBe(986);
    }, 1800000);
    // the count is the runs of the kill sweep that break the law. The old stub with the applying client breaks
    // `mintContext` (302 runs; 279 before the forced openings 29 to 32, 131 before the view held sibling sets, 135 before it kept refused writes) and `helloSince` (180) here and E7 in its pin only. `settledRefusalApplied` has no row:
    // through the client's queue no refusal names a write that is no longer pending in this sweep, so it dies in its
    // pin only (a copy put on the wire)
    it.each([
      [
        'the old stub with a client that applies an envelope before its welcome',
        { relayBroadcastsToAll: true, mutant: 'appliesBeforeWelcome' } as Cfg,
        'mintContext',
        302,
      ],
      [
        'held conflicts listed in verdict order',
        { mutant: 'conflictsInVerdictOrder' } as Cfg,
        'conflictOrder',
        22,
      ],
    ])(
      '%s breaks %s',
      (_, cfg, law, count) => {
        let n = 0;
        for (const p of probes(cfg, ALL, 150, 6)) if (p.broken.has(law)) n++;
        expect(n).toBe(count);
      },
      1800000,
    );
  });

  describe('MODEL journaled client: the sweeps of the acknowledgement API, the conflict round, the parking law and the floors round', () => {
    it('with a waiter opened at every write (the first 100 seeds of the sweep) every property holds, with and without the flag', () => {
      for (const cfg of [{}, { compactAtEveryGroup: true }] as Cfg[])
        expect(collect(waitedProbes(cfg, ALL)).examples).toEqual([]);
    }, 1800000);
    // the acknowledgement law reads what has not landed from the world's storage; `whenAcked` sees a wrong acked() only
    // where a waiter is pending then, so the runs with a waiter at every write see it far more often
    it('the acknowledgement API that ignores a submitted write that has not landed: runs red on ackedApi, hasUnacked and whenAcked over the sweep, then over the runs with a waiter at every write', () => {
      const count = (ps: Iterable<Probe>) => {
        const n = [0, 0, 0, 0];
        for (const p of ps) {
          n[0]++;
          ['ackedApi', 'hasUnacked', 'whenAcked'].forEach((l, i) => {
            if (p.broken.has(l)) n[i + 1]++;
          });
        }
        return n;
      };
      const cfg = { mutant: 'ackedIgnoresUnlanded' } as Cfg;
      expect([
        count(probes(cfg, [ackedApi])),
        count(waitedProbes(cfg, [ackedApi])),
      ]).toEqual([
        [1882, 1881, 1881, 497],
        [100, 100, 100, 96],
      ]);
    }, 1800000);
    // the kill sweep finds the listing in verdict order in 22 runs (1 before forced opening 31); this round makes several held conflicts whose
    // verdicts arrive out of write order (the pre-check's at an install before the relay's for an earlier write)
    it('over the conflict round (64 fixed schedules) every property holds, with and without the flag, and several conflicts are held in every run; held conflicts listed in verdict order break conflictOrder in 32 runs', () => {
      for (const cfg of [{}, { compactAtEveryGroup: true }] as Cfg[]) {
        const s = collect(conflictsEnumerated(cfg, ALL));
        expect(s.examples).toEqual([]);
        expect(s.counts.get('conflicts:several')).toBe(CONFLICT_CHOICES);
      }
      let n = 0;
      for (const p of conflictsEnumerated(
        { mutant: 'conflictsInVerdictOrder' },
        [conflictOrder],
      ))
        if (p.broken.has('conflictOrder')) n++;
      expect(n).toBe(UNDER_FLAG ? 0 : 32);
      expect(UNDER_FLAG || n >= 20).toBe(true);
    }, 1800000);
    // the main sweeps run every law, this one too; this test names what the parking law reaches, cheaply
    it('over the faithful sweep the parking law holds, with and without the flag, and reaches a window, a write discarded and listed there, one carried by the next seed, and a write after the deciding install settled', () => {
      for (const cfg of [{}, { compactAtEveryGroup: true }] as Cfg[]) {
        const s = sweep(cfg, [lostSeedParking]);
        expect(s.examples).toEqual([]);
        expect(
          [
            'parking:window',
            'parking:windowDiscarded',
            'parking:parkedDiscarded',
            'parking:carried',
            'parking:contestedDiscarded',
            'parking:afterSettled',
            'parking:afterDiscardedIneligible',
          ].filter((x) => !s.counts.get(x)),
        ).toEqual([]);
      }
    }, 1800000);
    it('over the floors round enumerated (384 fixed schedules) every property holds, with and without the flag, and the round reaches the held edit after a cut and after a compaction', () => {
      for (const cfg of [{}, { compactAtEveryGroup: true }] as Cfg[]) {
        const s = collect(floorsEnumerated(cfg, ALL));
        expect(s.examples).toEqual([]);
        expect(
          [
            'E1:replacedAbove0',
            'E1:heldAfterCut',
            'E1:heldAfterCutCompacted',
          ].filter((x) => !s.reached.has(x)),
        ).toEqual([]);
      }
    }, 1800000);
    // the count is the runs of the kill sweep (the laws named, over 150 seeds, 6 crash seeds, the openings and the
    // floors rounds) that break each law: the new law, then the two restatements of the fold (`durableIsFold` in
    // `recovery`, `seedGroup` in `seedLaws`)
    it.each([
      [
        'the parking window ending at the judgement',
        'lostSeedWindowSent',
        [93, 175, 93],
      ],
      [
        'the parking window kept past the deciding install',
        'lostSeedKeptPastInstall',
        [361, 692, 0],
      ],
      [
        'a parked write discarded without a listing',
        'parkedDiscardedUnlisted',
        [530, 0, 0],
      ],
    ] as [string, NonNullable<Cfg['mutant']>, number[]][])(
      '%s (%s): runs red on lostSeedParking, durableIsFold, seedGroup',
      (_, mutant, counts) => {
        const n = [0, 0, 0];
        for (const p of probes(
          { mutant },
          [lostSeedParking, recovery, seedLaws],
          150,
          6,
        ))
          ['lostSeedParking', 'durableIsFold', 'seedGroup'].forEach((l, i) => {
            if (p.broken.has(l)) n[i]++;
          });
        expect(n).toEqual(counts);
      },
      1800000,
    );
  });

  describe('MODEL journaled client: the compact state differential', () => {
    it('a state kept compact at every group changes nothing an observer sees: over the faithful sweep, played with and without the flag, every frame, welcome, answer, listing, notice, stored batch, waiter outcome and acknowledgement answer is the same at every step; held conflicts listed in verdict order differ (notices), so the comparison can fail', () => {
      const flag = { compactAtEveryGroup: true } as const;
      const d = differential(probes({}, [apiTrace]), probes(flag, [apiTrace]));
      expect(d.first).toEqual([]);
      expect(d.runs).toBe(1882);
      if (UNDER_FLAG) return;
      const old = { mutant: 'conflictsInVerdictOrder' } as const;
      // the schedule by hand whose verdicts are stored out of write order (seed 418118302 opening 1 showed this before the
      // replay bar changed that run's verdicts)
      const one = (cfg: Cfg) => {
        const w = new World(cfg);
        const p = probeOf(w);
        w.onStep = () => apiTrace(p);
        verdictsOutOfWriteOrder(w);
        return [p];
      };
      const bad = differential(one(old), one({ ...old, ...flag }));
      expect([...bad.differ.keys()]).toEqual(['notices']);
    }, 1800000);
  });

  describe('MODEL journaled client: the sweeps of waiters, the view and the conflict list after a verdict', () => {
    it('waiters at a refusal: over the runs with a waiter at every write and over the sweep, waiterRefused holds with and without the flag and is reached; the old behavior (the waiter resolves) breaks it', () => {
      for (const cfg of [{}, { compactAtEveryGroup: true }] as Cfg[]) {
        expect(collect(waitedProbes(cfg, [refusedWaiters])).examples).toEqual(
          [],
        );
      }
      const old = { mutant: 'refusalResolvesWaiters' } as Cfg;
      expect([
        tally(waitedProbes({}, [refusedWaiters]), ['waiterRefused'], []),
        tally(waitedProbes(old, [refusedWaiters]), [], ['waiterRefused']),
        tally(probes({}, [refusedWaiters]), ['waiterRefused'], []),
        tally(probes(old, [refusedWaiters]), [], ['waiterRefused']),
      ]).toEqual([
        [100, 66],
        [100, 66],
        [1882, 484],
        [1882, 484],
      ]);
    }, 1800000);
    it("the view after a verdict: over the sweep the mint oracle reads a refused write and a lost seed in the view, E7's first exception is used more than with the view that drops them, and that view breaks mintContext", () => {
      const reach = [
        'mintFrom:refused',
        'mintFrom:lostSeed',
        'E7.excuse:ownRefused',
        'E7.excuse:olderGeneration',
      ];
      const laws = ['mintContext', 'E1', 'E7'];
      const checks = [mintContext, relayEpochLaws];
      expect([
        tally(probes({}, checks), reach, laws),
        tally(probes({ mutant: 'refusedLeavesView' }, checks), reach, laws),
      ]).toEqual([
        [1882, 349, 213, 219, 0, 0, 0, 0],
        [1882, 349, 213, 206, 0, 327, 0, 0],
      ]);
    }, 1800000);
    it('the conflict list after a clear: over the sweep conflictsCleared holds with and without the flag and is reached; a cleared journal that keeps listing breaks it', () => {
      for (const cfg of [{}, { compactAtEveryGroup: true }] as Cfg[])
        expect(sweep(cfg, [conflictsCleared]).examples).toEqual([]);
      expect([
        tally(probes({}, [conflictsCleared]), ['conflicts:cleared'], []),
        tally(
          probes({ mutant: 'conflictsAfterClear' }, [conflictsCleared]),
          [],
          ['conflictsCleared'],
        ),
      ]).toEqual([
        [1882, 33],
        [1882, 24],
      ]);
    }, 1800000);
  });

  describe('MODEL journaled client: the sweeps of sibling sets, the press, subsumption and the acknowledgement after an ending', () => {
    it('the new laws hold over the sweep with and without the flag', () => {
      for (const cfg of [{}, { compactAtEveryGroup: true }] as Cfg[])
        expect(
          sweep(cfg, [
            mintContext,
            supersedesHeld,
            readiness,
            seedSubsumesUnstored,
            ackedApi,
          ]).examples,
        ).toEqual([]);
    }, 3600000);
    it('a seed as the root register: the pre-check judges fewer writes uncovered and the relay refuses fewer citation than with a seed cited at every path, which breaks mintContext', () => {
      const reach = ['precheck:uncovered', 'relay:citation'];
      const checks = [citeOutcomes, mintContext];
      counted('seed', [
        tally(probes({}, checks), reach, ['mintContext']),
        tally(probes({ mutant: 'seedCitedAtPath' }, checks), reach, [
          'mintContext',
        ]),
      ]);
    }, 1800000);
    it('every sibling cited: the mint oracle and the relay law are reached with several siblings, and citing only the newest breaks both', () => {
      const reach = [
        'mintCites:several',
        'supersedes:peer',
        'supersedes:several',
      ];
      const laws = ['mintContext', 'supersedesHeld'];
      const checks = [mintContext, supersedesHeld];
      counted('cites', [
        tally(probes({}, checks), reach, laws),
        tally(probes({ mutant: 'citesNewestOnly' }, checks), reach, laws),
      ]);
    }, 1800000);
    it('a replaced pending seed out of the view: reached, and keeping it breaks the mint oracle', () => {
      const reach = ['mintFrom:replacedSeed'];
      const laws = ['mintContext', 'supersedesHeld'];
      const checks = [mintContext, supersedesHeld];
      counted('replaced', [
        tally(probes({}, checks), reach, laws),
        tally(probes({ mutant: 'replacedSeedInView' }, checks), reach, laws),
      ]);
    }, 1800000);
    it('the press at a new generation: pressed again and ready, and the press kept breaks readiness and readyAfterPress', () => {
      const reach = ['readyAfterPressAgain', 'readyButUnpressed'];
      const laws = ['readiness', 'readyAfterPress'];
      counted('press', [
        tally(probes({}, [readiness]), reach, laws),
        tally(
          probes({ mutant: 'pressKeptAcrossGeneration' }, [readiness]),
          reach,
          laws,
        ),
      ]);
    }, 1800000);
    it('a carried refusal subsumed: reached, and subsuming conflicts only breaks seedSubsumesUnstored', () => {
      const reach = ['seed:subsumedUnstored'];
      const laws = ['seedSubsumesUnstored'];
      counted('subsumed', [
        tally(probes({}, [seedSubsumesUnstored]), reach, laws),
        tally(
          probes({ mutant: 'seedSubsumesConflictsOnly' }, [
            seedSubsumesUnstored,
          ]),
          reach,
          laws,
        ),
      ]);
    }, 1800000);
    it('acked() after an eject: over the runs with a waiter at every write and over the sweep, the two halves agree; the old ending breaks ackedApi', () => {
      const reach = ['ackedAfterEject', 'waiter:resolvedAfterEject'];
      const laws = ['ackedApi', 'ackedAgrees'];
      const old = { mutant: 'endingRejectsAll' } as Cfg;
      counted('eject', [
        tally(waitedProbes({}, [ackedApi]), reach, laws),
        tally(waitedProbes(old, [ackedApi]), reach, laws),
        tally(probes({}, [ackedApi]), reach, laws),
        tally(probes(old, [ackedApi]), reach, laws),
      ]);
    }, 1800000);
  });
  describe('MODEL journaled client: the sweeps of the view as the store shows it, and the press', () => {
    it('a refused write still in the store, not the newest at its path: reached, its cites removed, and applying only the newest breaks the mint oracle', () => {
      const reach = ['mintFrom:olderRefused', 'mintCites:olderRefusedRemoved'];
      const laws = ['mintContext', 'supersedesHeld'];
      const checks = [mintContext, supersedesHeld];
      expect([
        tally(probes({}, checks), reach, laws),
        tally(
          probes({ mutant: 'onlyNewestRefusedInView' }, checks),
          reach,
          laws,
        ),
      ]).toEqual(C4I_COUNTS['view']);
    }, 1800000);
    it('an early press after a reboot kept by a welcome of the held generation: reached, and comparing with the session breaks readiness', () => {
      const reach = ['pressKeptAtReboot', 'readyButUnpressed'];
      const laws = ['readiness', 'readyAfterPress'];
      expect([
        tally(probes({}, [readiness]), reach, laws),
        tally(
          probes({ mutant: 'pressComparedWithSession' }, [readiness]),
          reach,
          laws,
        ),
      ]).toEqual(C4I_COUNTS['press']);
    }, 1800000);
  });
  describe('MODEL journaled client: the sweeps of a clear that ends at its answer', () => {
    it('every law holds over the clearing sweep, with and without the flag, and each clearing shape is reached at its minimum', () => {
      for (const cfg of [{}, { compactAtEveryGroup: true }] as Cfg[]) {
        const ps = [...clearingProbes(cfg, ALL)];
        expect(collect(ps).examples).toEqual([]);
        const n = tally(ps, CLEARING_REACH, CLEARING_LAWS);
        expect(n).toEqual(C4J_COUNTS['faithful']);
        CLEARING_MIN.forEach((m, i) =>
          expect(n[i + 1]).toBeGreaterThanOrEqual(m),
        );
      }
    }, 1800000);
    it.each(C4J_KILLS)(
      '%s breaks its law over the clearing sweep',
      (_, cfg, law) => {
        const checks = [clearingLaws, leftAlone];
        const n = tally(
          clearingProbes(cfg, checks),
          CLEARING_REACH,
          CLEARING_LAWS,
        );
        expect(n).toEqual(C4J_COUNTS[cfg.mutant as string]);
        const at = 1 + CLEARING_REACH.length + CLEARING_LAWS.indexOf(law);
        expect(n[at]).toBeGreaterThan(0);
      },
      1800000,
    );
  });
} else {
  it.skip('nightly only, takes many hours: MMSTACK_NIGHTLY=1 nx run mesh:test-model-nightly', () =>
    undefined);
}
