import { describe, expect, it, vi } from 'vitest';
import {
  BEFORE,
  REPAIRED,
  explore,
  follow,
  type Bounds,
  type Report,
  type Rules,
} from '../testing/routed-write-model';

// ─────────────────────────────────────────────────────────────────────────────
// The routed write: a replica's write on its way to the owner, and what comes back.
//
// A replica numbers its own writes 1, 2, 3 and shows each at once. The owner holds the document.
// The port between them delivers in the order posted and loses nothing while the connection
// lives. When the connection drops, what the owner had posted to the replica is gone; what the
// replica had posted may still reach an owner that is kept, since a closed port delivers what was
// posted on it (`late` in a bound). A replica is `down`, `joining` (connected and waiting for a
// checkpoint) or `live`.
//
// The rules (`REPAIRED` in the model):
//   send        a write is posted only while the replica is live, and once. One made in any other
//               phase is held; when a checkpoint is handled the wait is over, and the held ones are
//               posted in the order made.
//   answer      the owner posts one answer for each write it receives, on the port the write came
//               on: taken when this arrival made the owner hold the write, refused otherwise.
//               Nothing else acknowledges a write: not the relayed envelope, not a checkpoint's
//               number.
//   door        the owner takes any valid version above its number for that origin. One at or
//               below it is not applied.
//   relay       only a taken write is relayed to subscribers.
//   refused     the replica drops the write, tells its maker, and rehydrates: it takes a
//               checkpoint, because its document shows a write the owner will never hold.
//   unsent      a write the port cannot carry is dropped, its maker told, and the replica
//               rehydrates. The writes after it are still posted.
//   disconnect  every pending `write()` rejects and its write is dropped (unanswered when it had
//               been posted, unposted when it was still held); a posted write of the store is
//               dropped and its maker told; a store write that was never posted stays held.
//   ownDoor     an arriving write the replica's own door refuses makes the replica rehydrate.
//   ownRelay    an own write that comes back relayed and was not posted on this connection makes
//               the replica rehydrate: the owner took it late, from a connection that had dropped.
//   While it rehydrates a replica's `applied` is unknown, so nothing compares equal with it, and
//   the checkpoint replaces it.
//
// A document is modeled as the set of writes whose effect it shows, and a frontier as the highest
// version per origin in that set. Checked on every state:
//   P1  a write the replica settled as taken (a `write()` promise resolved, a store write dropped
//       as done) is held by the owner that said so, while that owner lives.
//   P2  every write is in the buffer or has exactly one outcome; a write told refused, unsent or
//       unposted is never held by any owner.
//   P3  on a live connection one origin's versions reach the owner in rising order, and a held
//       write is above every version its replica ever posted.
//   P4  a derivation that arrived on the replica's port and whose frontier equals the replica's
//       `applied` was computed from the document the replica shows.
//   P5  a known `applied` is exactly the frontier of what the replica shows.
//   P6  with no further write and no further disconnect, every way of delivering what is in
//       flight ends, and ends with every replica live on the owner's document, the buffer empty
//       and every write told its outcome.
//   P7  a write the owner's door has no reason to refuse and the port can carry is never told
//       refused or unsent.
// A write told "unanswered" (posted, and the connection dropped before its answer) may or may not
// be with the owner: that outcome means unknown.
//
// Not covered here: a message lost on a live port; a value the owner itself cannot send; an owner
// whose receive raises (it answers by its number: taken when the number covers the write, refused
// when it does not); a checkpoint a replica cannot load; a replica that is destroyed; a peer of
// another protocol version; where an outcome is told (a promise, or the replica's list of failed
// writes: a step here is whole, so nothing of the app runs inside one); more than one writing
// replica; several replicas of one key on one connection; the step between a direct
// store write and its stamp; a later write whose ops build on a dropped one (a document here is a
// set of writes); whether an answered write outlives its owner (it does not: an answer is about
// one owner generation). And one thing the rules do not give, pinned below: seen from outside
// the port, at one instant, the frontier predicate can be true over two different documents.
// ─────────────────────────────────────────────────────────────────────────────

vi.setConfig({ testTimeout: 120_000 });

const NONE: Bounds = {
  writes: 0,
  refusable: 0,
  unsendable: 0,
  ownerWrites: 0,
  ownerRefusable: 0,
  drops: 0,
  restarts: 0,
  derivations: 0,
  extraSubscribes: 0,
  reader: false,
  readerDrops: 0,
  late: false,
};

const BOUNDS: readonly (readonly [string, Bounds])[] = [
  [
    'three writes (two refusable, one unsendable), two drops',
    { ...NONE, writes: 3, refusable: 2, unsendable: 1, drops: 2, late: true },
  ],
  [
    'four writes, one drop',
    { ...NONE, writes: 4, refusable: 1, unsendable: 1, drops: 1, late: true },
  ],
  [
    'three writes, one drop, the owner replaced once',
    {
      ...NONE,
      writes: 3,
      refusable: 1,
      unsendable: 1,
      drops: 1,
      restarts: 1,
      late: true,
    },
  ],
  [
    'two writes, the owner replaced twice',
    { ...NONE, writes: 2, refusable: 1, unsendable: 1, restarts: 2 },
  ],
  [
    'two writes, two owner writes (one the replica refuses), a derivation, one drop',
    {
      ...NONE,
      writes: 2,
      refusable: 1,
      unsendable: 1,
      ownerWrites: 2,
      ownerRefusable: 1,
      derivations: 1,
      drops: 1,
      late: true,
    },
  ],
  [
    'two writes, an owner write, a derivation, the owner replaced once',
    {
      ...NONE,
      writes: 2,
      refusable: 1,
      ownerWrites: 1,
      ownerRefusable: 1,
      derivations: 1,
      restarts: 1,
    },
  ],
  [
    'two writes, an owner write, a derivation, a checkpoint asked for no reason',
    {
      ...NONE,
      writes: 2,
      refusable: 1,
      unsendable: 1,
      ownerWrites: 1,
      ownerRefusable: 1,
      derivations: 1,
      extraSubscribes: 1,
    },
  ],
  [
    'a reader beside the writer: two writes, an owner write, a derivation',
    {
      ...NONE,
      writes: 2,
      refusable: 1,
      unsendable: 1,
      ownerWrites: 1,
      ownerRefusable: 1,
      derivations: 1,
      reader: true,
    },
  ],
  [
    'a reader beside the writer: three writes, one drop',
    {
      ...NONE,
      writes: 3,
      refusable: 1,
      unsendable: 1,
      drops: 1,
      reader: true,
      late: true,
    },
  ],
  [
    'a reader beside the writer: two writes, one drop, the owner replaced once',
    {
      ...NONE,
      writes: 2,
      refusable: 1,
      drops: 1,
      restarts: 1,
      reader: true,
      late: true,
    },
  ],
  [
    'a reader whose own connection drops: two writes, one drop, a derivation',
    {
      ...NONE,
      writes: 2,
      refusable: 1,
      drops: 1,
      derivations: 1,
      reader: true,
      readerDrops: 1,
      late: true,
    },
  ],
  [
    'a reader whose own connection drops: two writes, a derivation, the owner replaced once',
    {
      ...NONE,
      writes: 2,
      refusable: 1,
      restarts: 1,
      derivations: 1,
      reader: true,
      readerDrops: 1,
    },
  ],
  [
    'a reader that meets a gap: three writes (one unsendable), a derivation',
    { ...NONE, writes: 3, unsendable: 1, derivations: 1, reader: true },
  ],
];

const searched = new Map<string, Report>();
/** The search under the rules at one of `BOUNDS`, run once for the whole file. */
const underTheRules = (bounds: Bounds): Report => {
  const key = JSON.stringify(bounds);
  let r = searched.get(key);
  if (!r) searched.set(key, (r = explore(REPAIRED, bounds)));
  return r;
};

/** The properties a report shows broken, as `P1 P4`, or `nothing`. */
const broken = (r: Report): string => {
  const names = new Set(Object.keys(r.witnesses).map((w) => w.slice(0, 2)));
  if (r.unsettled) names.add('P6');
  return [...names].sort().join(' ') || 'nothing';
};

describe('routed write: order, answers and refusals, pure model [PROVEN, every state inside the bounds]', () => {
  describe('the rules keep P1 to P7', () => {
    it.each(BOUNDS)('%s', (_, bounds) => {
      const r = underTheRules(bounds);
      expect(r.witnesses).toEqual({});
      expect(r.unsettled).toBeNull();
      // the search really went through answers of both kinds, held writes and settled ends
      expect(r.counts['answersTaken']).toBeGreaterThan(100);
      if (bounds.refusable > 0)
        expect(r.counts['answersRefused']).toBeGreaterThan(100);
      expect(r.counts['heldFlushed']).toBeGreaterThan(100);
      expect(r.counts['checkpoints']).toBeGreaterThan(100);
      expect(r.counts['settledStates']).toBeGreaterThan(100);
      // and through writes that reached the owner after their connection had dropped
      if (bounds.late) {
        expect(r.counts['lateArrivals']).toBeGreaterThan(100);
        expect(r.counts['lateBelowTheNumber']).toBeGreaterThan(100);
      }
    });

    it('on a live connection the owner never meets a version at or below its number', () => {
      for (const [, bounds] of BOUNDS)
        expect(underTheRules(bounds).counts['duplicateArrivals']).toBe(0);
    });
  });

  describe('teeth: each rule, switched off alone, breaks what it guards', () => {
    const WRITER: Bounds = {
      ...NONE,
      writes: 2,
      refusable: 1,
      unsendable: 1,
      ownerWrites: 1,
      ownerRefusable: 1,
      derivations: 1,
      drops: 1,
    };
    /** No drop, and one checkpoint the writer asks for while it is live. */
    const ASKING: Bounds = { ...WRITER, drops: 0, extraSubscribes: 1 };
    const LATE: Bounds = {
      ...NONE,
      writes: 2,
      refusable: 1,
      unsendable: 1,
      ownerWrites: 1,
      derivations: 1,
      drops: 1,
      late: true,
    };
    const GAP: Bounds = {
      ...NONE,
      writes: 3,
      unsendable: 1,
      derivations: 1,
      reader: true,
    };
    const P1 = 'P1 settled as taken, and the owner does not hold it';
    const P4 = 'P4 a derivation reads as current over another document';
    const P5 = 'P5 applied is not the frontier of what is shown';
    const P7 = 'P7 a good write was told refused or unsent';
    const back = (change: Partial<Rules>, bounds = WRITER): Report =>
      explore({ ...REPAIRED, ...change }, bounds, { past: true });

    it('a write posted while the replica still joins breaks P3, P4 and P7', () => {
      const r = back({ send: 'connected' });
      expect(broken(r)).toBe('P3 P4 P7');
      // a write made while down is overtaken by the next one, and the owner's door refuses it
      expect(r.witnesses[P7]).toEqual([
        'a writes 1 (ok, store)',
        'a connects',
        'owner takes sub from a',
        'a writes 2 (ok, store)',
        'owner takes w 2 ok from a',
        'a takes checkpoint of generation 0 {}',
        'owner takes w 1 ok from a',
        'a takes answer taken 2',
        'a takes envelope a:2',
        'a takes answer refused 1',
      ]);
    });

    it('a checkpoint that posts every buffered write again breaks P2 and P3', () => {
      const r = back({ resend: 'all' }, ASKING);
      expect(broken(r)).toBe('P2 P3');
      expect(r.witnesses['P3 a version arrived out of order']).toEqual([
        'a connects',
        'owner takes sub from a',
        'a takes checkpoint of generation 0 {}',
        'a asks for a checkpoint',
        'owner takes sub from a',
        'a writes 1 (ok, store)',
        'owner takes w 1 ok from a',
        'a takes checkpoint of generation 0 {}',
        'owner takes w 1 ok from a',
      ]);
    });

    it('the relayed envelope read as the acknowledgment breaks P1, P4 and P6', () => {
      const r = back({ answer: 'echo' });
      expect(broken(r)).toBe('P1 P4 P6');
      // the owner relays a write it refused, and the replica reads the relay as "taken"
      expect(r.witnesses[P1]).toEqual([
        'a connects',
        'owner takes sub from a',
        'a takes checkpoint of generation 0 {}',
        'a writes 1 (bad, store)',
        'owner takes w 1 bad from a',
        'a takes envelope a:1',
      ]);
    });

    const REFUSED_THEN_GOOD = [
      'a connects',
      'owner takes sub from a',
      'a takes checkpoint of generation 0 {}',
      'a writes 1 (bad, store)',
      'owner takes w 1 bad from a',
      'a takes answer refused 1',
      'a writes 2 (ok, store)',
      'owner takes w 2 ok from a',
      'a takes answer taken 2',
      'a takes envelope a:2',
      'owner publishes a derivation',
      'a takes derivation {a:2}',
    ];

    it('a refusal nobody hears breaks P4 and P6', () => {
      const r = back({ refused: 'silent' });
      expect(broken(r)).toBe('P4 P6');
      expect(r.witnesses[P4]).toEqual(REFUSED_THEN_GOOD);
    });

    it('a refusal that is told and not rolled back breaks P4 and P6', () => {
      const r = back({ refused: 'tell' });
      expect(broken(r)).toBe('P4 P6');
      expect(r.witnesses[P4]).toEqual(REFUSED_THEN_GOOD);
    });

    it('a write that cannot be sent, told and not rolled back, breaks P4 and P6', () => {
      const r = back({ unsent: 'tell' });
      expect(broken(r)).toBe('P4 P6');
      expect(r.witnesses[P4]).toEqual([
        'a connects',
        'owner takes sub from a',
        'a takes checkpoint of generation 0 {}',
        'a writes 1 (raw, store)',
        'a writes 2 (ok, store)',
        'owner takes w 2 ok from a',
        'a takes answer taken 2',
        'a takes envelope a:2',
        'owner publishes a derivation',
        'a takes derivation {a:2}',
      ]);
    });

    it('a write that cannot be sent and stays in the buffer breaks P3, P4 and P6', () => {
      const r = back({ unsent: 'keep' });
      expect(broken(r)).toBe('P3 P4 P6');
      expect(r.witnesses['P3 a held write is below a posted one']).toEqual([
        'a connects',
        'owner takes sub from a',
        'a takes checkpoint of generation 0 {}',
        'a writes 1 (raw, store)',
        'a writes 2 (ok, store)',
      ]);
    });

    it('a disconnect that tells only `write()` breaks P2 and P6', () => {
      const r = back({ disconnect: 'silent' });
      expect(broken(r)).toBe('P2 P6');
      expect(
        r.witnesses['P2 a write left the buffer and nobody was told'],
      ).toEqual([
        'a connects',
        'a writes 1 (ok, store)',
        'the connection of a drops',
      ]);
    });

    it('a replica that ignores an arriving write its own door refuses breaks P6, and P4 where a first write above 1 is no gap', () => {
      const bounds = {
        ...NONE,
        ownerWrites: 2,
        ownerRefusable: 1,
        derivations: 1,
      };
      expect(broken(back({ ownDoor: 'ignore' }, bounds))).toBe('P6');
      const r = back({ ownDoor: 'ignore', counts: 'highest' }, bounds);
      expect(broken(r)).toBe('P4 P6');
      expect(r.witnesses[P4]).toEqual([
        'a connects',
        'owner takes sub from a',
        'a takes checkpoint of generation 0 {}',
        'owner writes 1 (bad)',
        'a takes envelope o0:1',
        'owner writes 2 (ok)',
        'a takes envelope o0:2',
        'owner publishes a derivation',
        'a takes derivation {o0:1,o0:2}',
      ]);
    });

    it('a replica that ignores its own write coming back from a dropped connection breaks P4 and P6', () => {
      const r = back({ ownRelay: 'ignore' }, LATE);
      expect(broken(r)).toBe('P4 P6');
      // the owner took write 1 after the new checkpoint was cut, and the replica never shows it
      expect(r.unsettled).toEqual([
        'a connects',
        'owner takes sub from a',
        'a takes checkpoint of generation 0 {}',
        'a writes 1 (ok, store)',
        'the connection of a drops',
        'a connects',
        'owner takes sub from a',
        'a takes checkpoint of generation 0 {}',
        'owner takes late w 1 ok from a',
        'a takes envelope a:1',
        '(nothing is in flight, and it is not settled)',
      ]);
      expect(r.witnesses[P4]).toEqual([
        'a connects',
        'owner takes sub from a',
        'a takes checkpoint of generation 0 {}',
        'a writes 1 (ok, store)',
        'the connection of a drops',
        'a connects',
        'owner takes sub from a',
        'a takes checkpoint of generation 0 {}',
        'owner takes late w 1 ok from a',
        'a takes envelope a:1',
        'a writes 2 (ok, store)',
        'owner takes w 2 ok from a',
        'a takes answer taken 2',
        'a takes envelope a:2',
        'owner publishes a derivation',
        'a takes derivation {a:1,a:2}',
      ]);
    });

    it('an `applied` that stays known while the replica rehydrates breaks P4, and P5 at a gap', () => {
      // after a refusal the replica still shows the refused write until its checkpoint lands
      expect(broken(back({ whileRehydrating: 'known' }))).toBe('P4');
      const r = back({ whileRehydrating: 'known' }, GAP);
      expect(broken(r)).toBe('P4 P5');
      // the envelope that showed the gap is folded, and its stamp is not counted
      expect(r.witnesses[P5]).toEqual([
        'a connects',
        'owner takes sub from a',
        'a writes 1 (raw, store)',
        'a writes 2 (ok, store)',
        'a takes checkpoint of generation 0 {}',
        'owner takes w 2 ok from a',
        'b takes envelope a:2',
      ]);
    });

    it('a replica that still counts as waiting while it posts its held writes breaks P4 and P6', () => {
      const r = back({ flushWhile: 'joining' });
      expect(broken(r)).toBe('P4 P6');
      // the failed send asks for nothing, and the replica goes live showing the unsent write
      expect(r.unsettled).toEqual([
        'a connects',
        'owner takes sub from a',
        'a writes 1 (raw, store)',
        'a takes checkpoint of generation 0 {}',
        '(nothing is in flight, and it is not settled)',
      ]);
    });

    it('a door that takes only the next version breaks P7', () => {
      const r = back({ door: 'next' });
      expect(broken(r)).toBe('P7');
      // the slot of a write that never arrived stops every good write after it
      expect(r.witnesses[P7]).toEqual([
        'a connects',
        'owner takes sub from a',
        'a writes 1 (raw, store)',
        'a writes 2 (ok, store)',
        'a takes checkpoint of generation 0 {}',
        'owner takes w 2 ok from a',
        'a takes answer refused 2',
      ]);
    });

    it('the package as it was breaks P1, P2, P3, P4 and P6, and P5 once a checkpoint is asked for', () => {
      expect(broken(explore(BEFORE, WRITER, { past: true }))).toBe(
        'P1 P2 P3 P4 P6',
      );
      const r = explore(BEFORE, ASKING, { past: true });
      expect(broken(r)).toBe('P1 P3 P4 P5 P6');
      // the echo clears the refused write, the checkpoint drops it from the document, and the
      // frontier joined from before still names it
      expect(r.witnesses[P5]).toEqual([
        'a connects',
        'owner takes sub from a',
        'a takes checkpoint of generation 0 {}',
        'a writes 1 (bad, store)',
        'owner takes w 1 bad from a',
        'a takes envelope a:1',
        'a asks for a checkpoint',
        'owner takes sub from a',
        'a takes checkpoint of generation 0 {}',
      ]);
    });
  });

  describe('rules kept for what they save, not for what they guard: switched off, nothing breaks', () => {
    const WITH_READER: Bounds = {
      ...NONE,
      writes: 2,
      refusable: 1,
      unsendable: 1,
      ownerWrites: 1,
      ownerRefusable: 1,
      derivations: 1,
      reader: true,
    };
    const ASKING: Bounds = {
      ...WITH_READER,
      reader: false,
      extraSubscribes: 1,
    };
    const LATE: Bounds = {
      ...NONE,
      writes: 2,
      refusable: 1,
      unsendable: 1,
      ownerWrites: 1,
      derivations: 1,
      drops: 1,
      late: true,
    };
    const off = (change: Partial<Rules>, bounds: Bounds): Report =>
      explore({ ...REPAIRED, ...change }, bounds, { past: true });

    it('a checkpoint number that also acknowledges changes no state at all', () => {
      const r = off({ checkpointAck: 'number' }, WITH_READER);
      expect(broken(r)).toBe('nothing');
      // on an ordered port the answer to a write is always ahead of a checkpoint that covers it
      expect(r.states).toBe(underTheRules(WITH_READER).states);
    });

    it('relaying a refused write costs every reader a checkpoint and breaks nothing', () => {
      const r = off({ relay: 'all' }, WITH_READER);
      expect(broken(r)).toBe('nothing');
      expect(r.counts['checkpoints']).toBeGreaterThan(
        underTheRules(WITH_READER).counts['checkpoints'],
      );
    });

    it('asking again while a checkpoint is awaited costs checkpoints and breaks nothing', () => {
      const r = off({ askAgain: true }, WITH_READER);
      expect(broken(r)).toBe('nothing');
      expect(r.counts['checkpoints']).toBeGreaterThan(
        underTheRules(WITH_READER).counts['checkpoints'],
      );
    });

    it('a version gap that only asks for a checkpoint breaks nothing here: no message is lost in this model', () => {
      // a gap is then always the slot of a write that never reached the owner, which no replica holds
      expect(broken(off({ gap: 'ask' }, WITH_READER))).toBe('nothing');
      expect(
        broken(
          off(
            { gap: 'ask' },
            { ...NONE, writes: 3, unsendable: 1, derivations: 1, reader: true },
          ),
        ),
      ).toBe('nothing');
    });

    it('an owner that answers and relays by its number costs checkpoints and breaks nothing', () => {
      // the false "taken" goes to a port nobody listens on, and the relay only starts a rehydrate
      const r = off({ taken: 'number' }, LATE);
      expect(broken(r)).toBe('nothing');
      expect(r.counts['checkpoints']).toBeGreaterThan(
        explore(REPAIRED, LATE).counts['checkpoints'],
      );
    });

    it('a checkpoint that joins a known frontier instead of replacing it breaks nothing under the rules', () => {
      // every rehydrate makes `applied` unknown first, so a checkpoint only meets a known one when
      // nothing was dropped since; before the rules it did not (the P5 run above)
      expect(broken(off({ checkpointFrontier: 'join' }, ASKING))).toBe(
        'nothing',
      );
    });
  });

  describe('PINNED: the runs that were found in the code before, each under both rule sets', () => {
    const ROOM: Bounds = {
      ...NONE,
      writes: 2,
      refusable: 1,
      unsendable: 1,
      ownerWrites: 2,
      ownerRefusable: 1,
      derivations: 1,
      drops: 1,
      restarts: 1,
      late: true,
    };
    const P1 = 'P1 settled as taken, and the owner does not hold it';
    const P2 = 'P2 a write left the buffer and nobody was told';
    const P4 = 'P4 a derivation reads as current over another document';
    const outcomes = (r: ReturnType<typeof follow>): string[] =>
      r.end.ledger.map((w) => w.outcome);

    // In the first two runs below the writes are store writes: nobody is told anything, and the
    // replica drops write 1 as done while the owner never held it. A silent loss.
    it.each([
      [
        'a write made while down, then `write()` before the checkpoint',
        [
          'a connects',
          'settle',
          'the connection of a drops',
          'a writes 1 (ok, store)',
          'a connects',
          'a writes 2 (ok, write())',
          'settle',
        ],
      ],
      [
        'a write made while down, then a store write before the checkpoint',
        [
          'a connects',
          'settle',
          'the connection of a drops',
          'a writes 1 (ok, store)',
          'a connects',
          'a writes 2 (ok, store)',
          'settle',
        ],
      ],
      [
        'first boot: one write before the connection, one before the checkpoint',
        [
          'a writes 1 (ok, store)',
          'a connects',
          'a writes 2 (ok, store)',
          'settle',
        ],
      ],
    ])('%s', (_, script) => {
      const before = follow(BEFORE, ROOM, script);
      expect(before.violations).toContain(P1);
      expect(outcomes(before)).toEqual(['taken', 'taken']);
      expect(before.end.owner.held).toEqual(['a:2']);
      expect(before.end.a.shown).toEqual(['a:1', 'a:2']);

      const now = follow(REPAIRED, ROOM, script);
      expect(now.violations).toEqual([]);
      expect(now.settled).toBe(true);
      expect(outcomes(now)).toEqual(['taken', 'taken']);
      expect(now.end.owner.held).toEqual(['a:1', 'a:2']);
    });

    // Before, the `write()` of a write the port cannot carry threw out of the call; the replica
    // kept showing the write and later dropped it as done, on the echo of the next one.
    it.each([
      ['a write the owner refuses', 'bad', 'refused'],
      ['a write the port cannot carry', 'raw', 'unsent'],
    ])('%s, then a good one', (_, kind, outcome) => {
      const script = [
        'a connects',
        'settle',
        `a writes 1 (${kind}, write())`,
        'settle',
        'a writes 2 (ok, write())',
        'settle',
        'owner publishes a derivation',
        'settle',
      ];
      const before = follow(BEFORE, ROOM, script);
      expect(before.violations).toContain(P1);
      expect(before.violations).toContain(P4);
      expect(before.end.a.shown).toEqual(['a:1', 'a:2']);
      expect(before.end.owner.held).toEqual(['a:2']);

      const now = follow(REPAIRED, ROOM, script);
      expect(now.violations).toEqual([]);
      expect(now.settled).toBe(true);
      expect(outcomes(now)).toEqual([outcome, 'taken']);
      expect(now.end.a.shown).toEqual(['a:2']);
    });

    it('an owner write the replica refuses, then a good one', () => {
      const script = [
        'a connects',
        'settle',
        'owner writes 1 (bad)',
        'settle',
        'owner writes 2 (ok)',
        'settle',
        'owner publishes a derivation',
        'settle',
      ];
      const before = follow(BEFORE, ROOM, script);
      expect(before.violations).toEqual([P4]);
      expect(before.end.a.shown).toEqual(['o0:2']);

      const now = follow(REPAIRED, ROOM, script);
      expect(now.violations).toEqual([]);
      expect(now.settled).toBe(true);
      expect(now.end.a.shown).toEqual(['o0:1', 'o0:2']);
    });

    it('a store write in flight when the owner is replaced', () => {
      const script = [
        'a connects',
        'settle',
        'a writes 1 (ok, store)',
        'the owner is replaced',
        'settle',
      ];
      const before = follow(BEFORE, ROOM, script);
      expect(before.violations).toEqual([P2]);
      expect(outcomes(before)).toEqual(['']);

      const now = follow(REPAIRED, ROOM, script);
      expect(now.violations).toEqual([]);
      expect(now.settled).toBe(true);
      expect(outcomes(now)).toEqual(['unanswered']);
    });

    it('a write that was never posted outlives a disconnect, and one behind a `write()` does not', () => {
      const now = follow(REPAIRED, ROOM, [
        'a connects',
        'a writes 1 (ok, store)',
        'a writes 2 (ok, write())',
        'the connection of a drops',
        'settle',
      ]);
      expect(now.violations).toEqual([]);
      expect(now.settled).toBe(true);
      // the `write()` never left: its maker hears that it was not sent, which is not "unknown"
      expect(outcomes(now)).toEqual(['taken', 'unposted']);
      expect(now.end.owner.held).toEqual(['a:1']);
    });

    it('a `write()` that was posted when the connection dropped is unanswered, not unposted', () => {
      const now = follow(REPAIRED, ROOM, [
        'a connects',
        'settle',
        'a writes 1 (ok, write())',
        'the connection of a drops',
        'what a dropped connection posted from 1 on is lost',
        'settle',
      ]);
      expect(now.violations).toEqual([]);
      expect(now.settled).toBe(true);
      expect(outcomes(now)).toEqual(['unanswered']);
      expect(now.end.owner.held).toEqual([]);
    });

    it('a write that reaches the owner after its connection dropped, behind the new checkpoint', () => {
      const script = [
        'a connects',
        'settle',
        'a writes 1 (ok, store)',
        'the connection of a drops',
        'a connects',
        'owner takes sub from a',
        'owner takes late w 1 ok from a',
        'settle',
        'a writes 2 (ok, store)',
        'settle',
        'owner publishes a derivation',
        'settle',
      ];
      const before = follow(BEFORE, ROOM, script);
      expect(before.violations).toContain(P4);
      expect(before.end.owner.held).toEqual(['a:1', 'a:2']);
      expect(before.end.a.shown).toEqual(['a:2']);

      const now = follow(REPAIRED, ROOM, script);
      expect(now.violations).toEqual([]);
      expect(now.settled).toBe(true);
      // "unanswered" is unknown: the maker was told at the drop, and the write landed after it
      expect(outcomes(now)).toEqual(['unanswered', 'taken']);
      expect(now.end.a.shown).toEqual(['a:1', 'a:2']);
    });
  });

  it('[CHARACTERIZED] seen from outside the port, the frontier predicate is true over two documents for a moment', () => {
    // A refused write and the next good one are both with the owner, and no answer has reached the
    // replica yet: both frontiers name write 2, and only the replica shows write 1. Nothing that
    // arrives on the replica's own port can see this, since the refusal travels ahead of any
    // derivation made after it (P4). A reader with a second connection to the same owner could.
    // This flips when an owner stops an origin at a refusal until its replica has rehydrated.
    for (const [, bounds] of BOUNDS) {
      if (bounds.refusable === 0) continue;
      expect(underTheRules(bounds).outside).toEqual([
        'a connects',
        'owner takes sub from a',
        'a takes checkpoint of generation 0 {}',
        'a writes 1 (bad, store)',
        'owner takes w 1 bad from a',
        'a writes 2 (ok, store)',
        'owner takes w 2 ok from a',
      ]);
    }
  });
});
