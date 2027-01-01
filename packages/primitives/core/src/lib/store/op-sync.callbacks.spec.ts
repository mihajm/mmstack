import { signal, type WritableSignal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { StoreOp } from './op-log';
import {
  OP_PROTO_VERSION,
  opSync,
  type OpEnvelope,
  type OpSyncOptions,
} from './op-sync';

type Doc = Record<string, unknown>;

const from = (
  version: number,
  path: readonly (string | number)[],
  next: unknown,
  origin = 'r',
): OpEnvelope => ({
  proto: OP_PROTO_VERSION,
  instance: 'g',
  origin,
  writer: `w-${origin}`,
  version,
  hlc: { p: version * 10, l: 0 },
  policyVersion: 0,
  ops: [{ kind: 'set', path, next, cites: [], epoch: 0 }],
});

const replica = (
  start: Doc,
  opt: Partial<OpSyncOptions> = {},
  wrap: (doc: WritableSignal<Doc>) => void = () => undefined,
  equal?: (a: Doc, b: Doc) => boolean,
) =>
  TestBed.runInInjectionContext(() => {
    const doc = signal<Doc>(start, equal ? { equal } : undefined);
    wrap(doc);
    const sync = opSync(doc, { writer: 'w', origin: 'me', ...opt });
    const sent: OpEnvelope[] = [];
    sync.subscribe((env) => sent.push(env));
    const values = () =>
      sent.flatMap((env) =>
        env.ops.map((op) => [
          op.path.join('.'),
          op.kind === 'set' ? op.next : undefined,
          op.epoch,
        ]),
      );
    return { doc, sync, sent, values };
  });

const thrownBy = (run: () => void): string => {
  try {
    run();
  } catch (error) {
    return String(error);
  }
  return 'nothing';
};

describe('opSync: a scope opened from the gap callback', () => {
  it.each(['override', 'commitScope'] as const)(
    '%s is refused before it writes, the envelope is not taken, and it is taken when it comes again',
    (method) => {
      let isOpen = true;
      const r: ReturnType<typeof replica> = replica(
        { a: 0 },
        {
          onGap: () => {
            if (!isOpen) return;
            const body = () => r.doc.set({ a: 'scope' });
            if (method === 'override') r.sync.override(body);
            else r.sync.commitScope(r.sync.captureFrontier(), body);
          },
        },
      );
      r.sync.receive(from(1, ['b'], 1));
      expect(thrownBy(() => r.sync.receive(from(3, ['b'], 3)))).toContain(
        `${method} was called from \`onGap\``,
      );
      expect(r.doc()).toEqual({ a: 0, b: 1 });
      expect(r.sync.watermark()['r']).toBe(1);
      isOpen = false;
      r.sync.receive(from(3, ['b'], 3));
      expect(r.doc()).toEqual({ a: 0, b: 3 });
      r.sync.override(() => r.doc.update((d) => ({ ...d, a: 'after' })));
      expect(r.values()).toEqual([['a', 'after', 1]]);
    },
  );
});

describe('opSync: a subscriber that writes and makes a telling call each time it is told', () => {
  const calls: readonly [
    string,
    (r: ReturnType<typeof replica>, n: number) => void,
  ][] = [
    [
      'flush',
      (r, n) => {
        r.doc.set({ n });
        r.sync.flush();
      },
    ],
    [
      'emitOps',
      (r, n) => r.sync.emitOps([{ kind: 'set', path: ['n'], next: n }]),
    ],
    ['override', (r, n) => r.sync.override(() => r.doc.set({ n }))],
  ];

  it.each(calls)(
    '%s: ends at a bound, with an error that says what to do',
    (_name, call) => {
      const r = replica(
        { n: 0 },
        { driver: () => ({ destroy: () => undefined }) },
      );
      let isEndless = true;
      let n = 0;
      const stop = r.sync.subscribe(() => {
        if (isEndless) call(r, ++n);
      });
      const error = thrownBy(() => {
        r.doc.set({ n: -1 });
        r.sync.flush();
      });
      expect(error).toContain('Let the subscriber write only when');
      expect(error).not.toContain('call stack');
      expect(n).toBeLessThan(200);

      isEndless = false;
      stop();
      r.sync.flush();
      r.doc.set({ n: 'after' });
      r.sync.flush();
      expect(r.values().at(-1)?.[1]).toBe('after');
      expect(r.sent.map((env) => env.version)).toEqual(
        r.sent.map((_, i) => i + 1),
      );
      expect(r.sync.behind()).toBe(false);
    },
  );

  it('a subscriber that stops by itself below the bound is not refused', () => {
    const r = replica(
      { n: 0 },
      { driver: () => ({ destroy: () => undefined }) },
    );
    r.sync.subscribe(() => {
      const n = r.doc()['n'] as number;
      if (n >= 90) return;
      r.doc.set({ n: n + 1 });
      r.sync.flush();
    });
    r.doc.set({ n: 1 });
    r.sync.flush();
    expect(r.doc()).toEqual({ n: 90 });
    expect(r.sent.length).toBe(90);
  });
});

describe('opSync: a restore made in the body of a scope', () => {
  it('is refused, the write of the body goes out under the scope and the replica lives', () => {
    let isAsked = false;
    const r: ReturnType<typeof replica> = replica(
      { a: 0 },
      {
        folds: [
          {
            path: 'a',
            fold: (all) => {
              if (isAsked) r.doc.set({ a: 'asked' });
              return { kind: 'set', value: all[0].value };
            },
          },
        ],
      },
    );
    let refused = '';
    r.sync.override(() => {
      r.doc.set({ a: 'body' });
      isAsked = true;
      refused = thrownBy(() => r.sync.restore([from(1, ['a'], 'tail', 'me')]));
      isAsked = false;
    });
    expect(refused).toContain('restore was called while');
    expect(r.doc()).toEqual({ a: 'body' });
    expect(r.values()).toEqual([['a', 'body', 1]]);
    r.doc.set({ a: 'later' });
    r.sync.flush();
    expect(r.values().at(-1)?.[1]).toBe('later');
  });
});

describe('opSync: a document that does not take what it is given', () => {
  it('a set that ends in a third value and raises, as a scope closes: the body is taken back and nothing of it is sent', () => {
    let isArmed = false;
    const r = replica({ a: 0 }, {}, (doc) => {
      const set = doc.set.bind(doc);
      doc.set = (next) => {
        set(next);
        if (!isArmed) return;
        isArmed = false;
        set({ ...next, w: 'third' });
        throw new Error('watcher');
      };
    });
    const error = thrownBy(() =>
      r.sync.commitScope(r.sync.captureFrontier(), () => {
        r.doc.set({ a: 'body' });
        isArmed = true;
      }),
    );
    expect(error).toContain('watcher');
    expect(r.doc()).toEqual({ a: 0 });
    expect(r.sync.settled()).toBe(true);
    r.sync.flush();
    expect(r.doc()).toEqual({ a: 0 });
    expect(r.sync.settled()).toBe(true);
    expect(r.values()).toEqual([]);
  });

  it('an `equal` that calls a change equal: the envelope is refused aloud, and no old value goes out', () => {
    let isBlind = true;
    const r = replica({ a: 0 }, {}, undefined, (x, y) => isBlind || x === y);
    expect(thrownBy(() => r.sync.receive(from(1, ['a'], 5)))).toContain(
      'did not take a value',
    );
    r.sync.flush();
    expect(r.values()).toEqual([]);
    expect(r.sync.watermark()).toEqual({});
    isBlind = false;
    r.sync.receive(from(1, ['a'], 5));
    expect(r.doc()).toEqual({ a: 5 });
    r.sync.flush();
    expect(r.values()).toEqual([]);
  });

  it('a setter that defers: the envelope is refused aloud, and no old value goes out', () => {
    let deferred: (() => void) | undefined;
    const r = replica({ a: 0 }, {}, (doc) => {
      const set = doc.set.bind(doc);
      doc.set = (next) => void (deferred = () => set(next));
    });
    expect(thrownBy(() => r.sync.receive(from(1, ['a'], 5)))).toContain(
      'did not take a value',
    );
    r.sync.flush();
    expect(r.values()).toEqual([]);
    deferred?.();
    r.sync.flush();
    expect(r.values().map(([, value]) => value)).not.toContain(0);
  });
});

describe('opSync.restore: a pending edit the restored document has no place for', () => {
  const tail = (path: readonly (string | number)[], next: unknown) => [
    from(4, path, next, 'me'),
  ];
  const edits: readonly [
    string,
    Doc,
    (doc: WritableSignal<Doc>) => void,
    OpEnvelope[],
    readonly StoreOp[],
  ][] = [
    [
      'an item past the end',
      { list: [1, 2, 3], x: 0 },
      (doc) => doc.set({ list: [1, 2, 30], x: 0 }),
      tail(['list'], [1]),
      [{ kind: 'set', path: ['list', 2], next: 30, prev: 3 }],
    ],
    [
      'a field of an item past the end',
      { list: [{ n: 1 }, { n: 2 }], x: 0 },
      (doc) =>
        doc.update((d) => ({
          ...d,
          list: [(d['list'] as Doc[])[0], { n: 20 }],
        })),
      tail(['list'], [{ n: 1 }]),
      [{ kind: 'set', path: ['list', 1, 'n'], next: 20, prev: 2 }],
    ],
    [
      'an item of an array that is a value now',
      { list: [1, 2], x: 0 },
      (doc) => doc.set({ list: [1, 20], x: 0 }),
      tail(['list'], null),
      [{ kind: 'set', path: ['list', 1], next: 20, prev: 2 }],
    ],
  ];

  it.each(edits)(
    '%s: it goes out above the tail, and shows once its place exists',
    (_name, start, edit, envs, ops) => {
      const r = replica(start, { emit: { arrays: 'index' } });
      edit(r.doc);
      r.sync.restore(envs, 4);
      expect(r.doc()['list']).toEqual(
        (envs[0].ops[0] as { next: unknown }).next,
      );
      expect(r.sync.behind()).toBe(true);
      expect(r.sent).toEqual([]);
      r.sync.flush();
      expect(r.sent.map((env) => env.version)).toEqual([5]);
      expect(
        r.sent[0].ops.map(({ cites: _c, epoch: _e, ...op }) => op),
      ).toEqual(ops);
      expect(r.sync.behind()).toBe(false);
      r.doc.update((d) => ({ ...d, x: 1 }));
      r.sync.flush();
      expect(r.values().at(-1)).toEqual(['x', 1, 0]);

      const peer = replica(start);
      for (const env of [...envs, ...r.sent])
        peer.sync.receive({ ...env, origin: 'p' });
      expect(peer.doc()).toEqual(r.doc());
    },
  );

  it('the rest of the pending edit stays pending, and goes out after it', () => {
    const r = replica({ list: [1, 2, 3], x: 0 }, { emit: { arrays: 'index' } });
    r.doc.set({ list: [10, 2, 30], x: 7 });
    r.sync.restore(tail(['list'], [1]), 4);
    expect(r.doc()).toEqual({ list: [10], x: 7 });
    r.sync.flush();
    expect(r.values()).toEqual([
      ['list.2', 30, 0],
      ['list.0', 10, 0],
      ['x', 7, 0],
    ]);
  });

  it('when it cannot be stamped the call says which edit is lost, and the tail is in', () => {
    let isBroken = false;
    const r = replica(
      { list: [1, 2, 3] },
      {
        emit: { arrays: 'index' },
        emissionFloor: () => {
          if (isBroken) throw new Error('floor');
          return 0;
        },
      },
    );
    r.doc.set({ list: [1, 2, 30] });
    isBroken = true;
    expect(thrownBy(() => r.sync.restore(tail(['list'], [1]), 4))).toContain(
      '["list",2]',
    );
    isBroken = false;
    expect(r.doc()).toEqual({ list: [1] });
    r.doc.set({ list: [5] });
    r.sync.flush();
    expect(r.values()).toEqual([['list.0', 5, 0]]);
  });
});
