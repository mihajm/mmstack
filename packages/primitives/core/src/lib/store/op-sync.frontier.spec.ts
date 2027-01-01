import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { compareHlc, createHlcClock, type Hlc } from './hlc';
import {
  frontierEquals,
  OP_PROTO_VERSION,
  opSync,
  validateEnvelope,
  type OpEnvelope,
  type OpSync,
  type OpSyncOptions,
} from './op-sync';

type Doc = Record<string, number>;

/** Version `version` of `origin` sets a key of its own, so what is held can be read off the document. */
const write = (version: number, origin = 'r'): OpEnvelope => ({
  proto: OP_PROTO_VERSION,
  instance: 'g',
  origin,
  writer: `w-${origin}`,
  version,
  hlc: { p: version * 10, l: 0 },
  policyVersion: 0,
  ops: [
    {
      kind: 'set',
      path: [`${origin}${version}`],
      next: version,
      cites: [],
      epoch: 0,
    },
  ],
});

const replica = (opt: Partial<OpSyncOptions> = {}, origin = 'me') =>
  TestBed.runInInjectionContext(() => {
    const doc = signal<Doc>({});
    const sync = opSync(doc, { writer: 'w', origin, ...opt });
    return { doc, sync, holds: () => Object.keys(doc()).sort() };
  });

const checkpointOf = (...envs: readonly OpEnvelope[]) => {
  const { sync } = replica({}, 'source');
  for (const env of envs) sync.receive(env);
  return sync.snapshot();
};

type Gap = [string, number, number];

describe('opSync.hydrate: a checkpoint older than what is held', () => {
  it('lowers the number with the state, so a second delivery is taken and the replicas end the same', () => {
    const old = checkpointOf(write(1));
    const r = replica();
    r.sync.receive(write(1));
    r.sync.receive(write(2));
    r.sync.hydrate(old);
    expect(r.holds()).toEqual(['r1']);
    expect(r.sync.watermark()).toEqual({ r: 1 });
    r.sync.receive(write(2));
    expect(r.holds()).toEqual(['r1', 'r2']);
    expect(r.sync.watermark()).toEqual({ r: 2 });
  });

  it('tells the gap at the next write of that origin', () => {
    const gaps: Gap[] = [];
    const old = checkpointOf(write(1));
    const r = replica({ onGap: (...gap) => gaps.push(gap) });
    for (const v of [1, 2, 3]) r.sync.receive(write(v));
    r.sync.hydrate(old);
    r.sync.receive(write(4));
    expect(gaps).toEqual([['r', 2, 4]]);
  });

  it('an origin the checkpoint does not know is told as a gap from its first write', () => {
    const gaps: Gap[] = [];
    const r = replica({ onGap: (...gap) => gaps.push(gap) });
    r.sync.receive(write(1));
    r.sync.receive(write(2));
    r.sync.hydrate(checkpointOf(write(1, 'q')));
    expect(r.sync.watermark()).toEqual({ q: 1 });
    r.sync.receive(write(3));
    expect(gaps).toEqual([['r', 1, 3]]);
  });

  it('does not hand a newcomer a number for a write that is gone', () => {
    const r = replica();
    r.sync.receive(write(1));
    r.sync.receive(write(2));
    r.sync.hydrate(checkpointOf(write(1)));
    const newcomer = replica({}, 'new');
    newcomer.sync.hydrate(r.sync.snapshot());
    newcomer.sync.receive(write(2));
    expect(newcomer.holds()).toEqual(['r1', 'r2']);
  });

  it('the applied stamp of an origin falls with its number, and stays where the checkpoint covers it', () => {
    const old = checkpointOf(write(1), write(1, 'q'));
    const r = replica();
    const peer = replica({}, 'peer');
    for (const env of [write(1), write(1, 'q'), write(2)]) {
      r.sync.receive(env);
      peer.sync.receive(env);
    }
    r.sync.hydrate(old);
    expect(r.sync.appliedFrontier()).toEqual({
      r: { p: 10, l: 0 },
      q: { p: 10, l: 0 },
    });
    expect(
      frontierEquals(r.sync.appliedFrontier(), peer.sync.appliedFrontier()),
    ).toBe(false);

    const settled = { ...checkpointOf(write(1), write(2)), registers: [] };
    peer.sync.hydrate(settled);
    expect(peer.sync.appliedFrontier()['r']).toEqual({ p: 20, l: 0 });
  });

  it('never lowers the number of its own next write', () => {
    const sent: OpEnvelope[] = [];
    const r = replica();
    r.sync.subscribe((env) => sent.push(env));
    for (const v of [1, 2, 3]) {
      r.doc.update((d) => ({ ...d, own: v }));
      r.sync.flush();
    }
    r.sync.hydrate(checkpointOf(write(1)), []);
    r.doc.update((d) => ({ ...d, own: 4 }));
    r.sync.flush();
    expect(sent.map((env) => env.version)).toEqual([1, 2, 3, 4]);
  });

  it('a hydrate that raises leaves the numbers and the applied stamps as they were', () => {
    let isBroken = false;
    const r = replica({
      folds: [
        {
          path: '*',
          fold: ([one]) => {
            if (isBroken) throw new Error('fold');
            return { kind: 'set', value: one.value };
          },
        },
      ],
    });
    r.sync.receive(write(1));
    r.sync.receive(write(2));
    const old = checkpointOf(write(1, 'q'), write(1));
    isBroken = true;
    expect(() => r.sync.hydrate(old)).toThrow('fold');
    expect(r.sync.watermark()).toEqual({ r: 2 });
    expect(r.sync.appliedFrontier()).toEqual({ r: { p: 20, l: 0 } });
    expect(r.holds()).toEqual(['r1', 'r2']);
  });
});

describe('opSync.versionOf', () => {
  it('is the watermark at one origin through a write, a receive and a hydrate, and 0 where there is none', () => {
    const r = replica();
    const agrees = () => {
      const wm = r.sync.watermark();
      for (const o of ['me', 'r', 'q', 'toString'])
        expect(r.sync.versionOf(o)).toBe(Object.hasOwn(wm, o) ? wm[o] : 0);
      return ['me', 'r', 'q'].map(r.sync.versionOf);
    };
    expect(agrees()).toEqual([0, 0, 0]);
    r.doc.set({ own: 1 });
    // a pending write has no number yet
    expect(agrees()).toEqual([0, 0, 0]);
    r.sync.flush();
    r.sync.receive(write(1));
    r.sync.receive(write(2));
    expect(agrees()).toEqual([1, 2, 0]);
    r.sync.hydrate(checkpointOf(write(1), write(1, 'q')));
    expect(agrees()).toEqual([1, 1, 1]);
  });
});

describe('opSync.receive: what a gap tells', () => {
  it('a first write above version 1 is a gap, a first write at 1 is none', () => {
    const gaps: Gap[] = [];
    const r = replica({ onGap: (...gap) => gaps.push(gap) });
    r.sync.receive(write(1, 'q'));
    r.sync.receive(write(3));
    r.sync.receive(write(4));
    expect(gaps).toEqual([['r', 1, 3]]);
    expect(r.holds()).toEqual(['q1', 'r3', 'r4']);
  });

  it('a gap callback that loads an older checkpoint is told again what is missing now, once', () => {
    const gaps: Gap[] = [];
    const old = checkpointOf(write(1));
    const r: ReturnType<typeof replica> = replica({
      onGap: (...gap) => {
        gaps.push(gap);
        r.sync.hydrate(old);
      },
    });
    for (const v of [1, 2, 4]) r.sync.receive(write(v));
    expect(gaps).toEqual([
      ['r', 3, 4],
      ['r', 2, 4],
    ]);
    expect(r.holds()).toEqual(['r1', 'r4']);
  });
});

describe('opSync.hydrate: what loading costs and stamps', () => {
  const firstStampAfter = (count: number): Hlc => {
    const clock = createHlcClock(() => 1);
    const r = replica({ clock });
    const envs = Array.from({ length: count }, (_, i) => write(i + 1)).map(
      (env) => ({ ...env, hlc: { p: 500, l: env.version } }),
    );
    const top = { ...write(1, 'top'), hlc: { p: 500, l: 1000 } };
    r.sync.hydrate(checkpointOf(top, ...envs));
    r.doc.update((d) => ({ ...d, own: 1 }));
    r.sync.flush();
    return r.sync.lastStamp() as Hlc;
  };

  it('the next own stamp is above every loaded one and does not depend on how many there are', () => {
    const few = firstStampAfter(2);
    expect(compareHlc(few, { p: 500, l: 1000 })).toBeGreaterThan(0);
    expect(firstStampAfter(40)).toEqual(few);
  });

  it('keeps no undo entry per register it loads', () => {
    const lookups = (count: number): number => {
      const state = checkpointOf(
        ...Array.from({ length: count }, (_, i) => write(i + 1)),
      );
      const r: { sync: OpSync<Doc> } = replica();
      const has = vi.spyOn(Map.prototype, 'has');
      try {
        r.sync.hydrate(state);
        return has.mock.calls.length;
      } finally {
        has.mockRestore();
      }
    };
    expect(lookups(400) - lookups(10)).toBeLessThan(390);
  });
});

describe('opSync: a number no envelope may carry', () => {
  const withEpoch = (epoch: number): OpEnvelope => {
    const env = write(1);
    return { ...env, ops: [{ ...env.ops[0], epoch }] };
  };

  it.each([0.5, 2 ** 53, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    'an envelope with epoch %s is refused whole',
    (epoch) => {
      const warn = vi
        .spyOn(console, 'warn')
        .mockImplementation(() => undefined);
      const reasons: string[] = [];
      const r = replica({ onReject: (_env, reason) => reasons.push(reason) });
      r.sync.receive(withEpoch(epoch));
      expect(reasons).toEqual(['epoch']);
      expect(r.sync.watermark()).toEqual({});
      warn.mockRestore();
    },
  );

  it('the last safe integer is an epoch and a version, and nothing past it is', () => {
    const last = Number.MAX_SAFE_INTEGER;
    expect(validateEnvelope(withEpoch(last))).toBeNull();
    expect(validateEnvelope(write(last))).toBeNull();
    expect(validateEnvelope(write(last + 1))).toBe('version');
  });

  it.each([
    [0.5, 1],
    [2 ** 60, Number.MAX_SAFE_INTEGER],
  ])(
    'a write over a loaded epoch of %s goes out at %s, which every peer takes',
    (loaded, sent) => {
      const state = checkpointOf(write(1));
      const [reg] = state.registers;
      const r = replica();
      const envs: OpEnvelope[] = [];
      r.sync.subscribe((env) => envs.push(env));
      r.sync.hydrate({
        ...state,
        registers: [
          { ...reg, siblings: [{ ...reg.siblings[0], epoch: loaded }] },
        ],
      });
      r.doc.set({ r1: 7 });
      r.sync.flush();
      expect(envs.map((env) => env.ops[0].epoch)).toEqual([sent]);
      expect(validateEnvelope(envs[0])).toBeNull();
    },
  );

  it.each([0.5, -1, Number.NaN, 2 ** 53])(
    'a checkpoint number of %s claims nothing',
    (wm) => {
      const r = replica();
      r.sync.hydrate({ ...checkpointOf(write(1)), wm: { r: wm, me: wm } });
      expect(r.sync.watermark()).toEqual({});
      r.sync.receive(write(2));
      expect(r.holds()).toEqual(['r1', 'r2']);
    },
  );
});
