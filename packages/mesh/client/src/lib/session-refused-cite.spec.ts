/**
 * A write that cites an earlier write of its own author which the room refused, sent before the
 * author heard of that. The relay admits it when the refused stamp lies between two it admitted.
 * Nothing stands at that stamp, so nothing is taken away by it but the author's own older writes.
 */
import type { OpEnvelope } from '@mmstack/mesh-protocol';
import {
  flush,
  originsWorld,
  type OriginsClient,
  type OriginsWorld,
} from './testing/origins-world';

const KEYS = ['title', 'other'] as const;
type Key = (typeof KEYS)[number];
const dot = (origin: string, h: { p: number; l: number }): string =>
  `${origin} ${h.p} ${h.l}`;

/** Passes on what `c` sent, and keeps which of its writes the room refused. */
class Watched {
  readonly refused = new Set<string>();
  /** Admitted writes that cite a refused one of their author. */
  cited = 0;
  constructor(
    private readonly w: OriginsWorld,
    readonly c: OriginsClient,
  ) {}

  async send(most = Infinity): Promise<void> {
    await flush();
    const link = this.c.link();
    for (let n = 0; n < most && link.up.length; n++) {
      const [m] = link.up;
      const before = link.down.length;
      link.toRelay();
      if (m.t === 'env') this.note(m.env, link.down.slice(before));
      await flush();
    }
  }
  private note(env: OpEnvelope, answers: readonly { t: string }[]): void {
    const { origin, hlc, version, ops } = env;
    if (!this.w.admitted(this.c).includes(version)) {
      const isRefused = answers.some(
        (m) =>
          m.t === 'drop' &&
          ['epoch-bump', 'citation'].includes(
            (m as unknown as { reason: string }).reason,
          ),
      );
      if (isRefused) this.refused.add(dot(origin, hlc));
      return;
    }
    if (
      ops.some((op) =>
        op.cites.some((x) => this.refused.has(dot(x.origin, x.hlc))),
      )
    )
      this.cited++;
  }
}

const put = (c: OriginsClient, key: Key, value: unknown, isRaised = false) => {
  if (!isRaised) return c.set(key, value as string);
  c.sync.override(() => c.doc[key].set(value as string));
  c.sync.flush();
};

/** Everybody shows the same, and so does one that comes now, and all after a cut and a restart. */
const agree = async (w: OriginsWorld, seen: string): Promise<unknown> => {
  await w.pump();
  const late = await w.client(`late ${w.clients.length}`);
  await w.pump();
  const shown = JSON.stringify(late.doc());
  for (const c of w.clients)
    if (c.isAlive)
      expect([
        seen,
        c.name,
        JSON.stringify(c.doc()),
        c.session.status(),
      ]).toEqual([seen, c.name, shown, 'live']);
  expect([seen, w.faults]).toEqual([seen, []]);
  await late.leave();
  late.kill();
  return late.doc();
};

it.each([
  ['a value', 'before', 'refused', 'after'],
  [
    'rows',
    [{ id: 1 }],
    [{ id: 1 }, { id: 2 }],
    [{ id: 1 }, { id: 2 }, { id: 3 }],
  ],
])(
  'cites a refused write of its own, %s: author, peer, a late one and a restored room agree',
  async (_, before, refused, after) => {
    const w = originsWorld();
    const b = await w.client('b');
    await w.pump();
    const a = await w.client('a');
    await w.pump();
    const watched = new Watched(w, a);
    put(a, 'title', before);
    await w.pump();
    put(a, 'title', refused, true);
    put(a, 'other', 'elsewhere');
    await watched.send();
    expect(watched.refused.size).toBe(1);
    w.allowBumps(true);
    put(a, 'title', after);
    await watched.send();
    expect(watched.cited).toBe(1);

    const doc = await agree(w, 'as it is');
    expect(doc).toEqual({ title: after, other: 'elsewhere', items: {} });
    await w.restart();
    expect(await agree(w, 'restored')).toEqual(doc);
    w.cut();
    expect(await agree(w, 'cut')).toEqual(doc);
    put(b, 'title', 'b');
    expect(await agree(w, 'written over')).toMatchObject({ title: 'b' });
  },
);

it('random histories with refused writes cited by their author end the same everywhere', async () => {
  let cited = 0;
  for (let seed = 1; seed <= 12; seed++) {
    let x = seed * 2654435761;
    const r = (n: number): number => {
      x = (Math.imul(x ^ (x >>> 15), 2246822519) + 0x9e3779b9) | 0;
      return ((x ^ (x >>> 13)) >>> 0) % n;
    };
    const w = originsWorld({ journalLimit: r(2) ? undefined : 3 });
    const all: Watched[] = [];
    for (const name of ['a', 'b', 'c']) {
      all.push(new Watched(w, await w.client(name)));
      await w.pump();
    }
    for (let step = 0; step < 40; step++) {
      const one = all[r(3)];
      const act = r(20);
      if (act < 9) {
        const key = KEYS[r(2)];
        const was = one.c.doc()[key] as unknown;
        const row = { id: step };
        const value =
          r(3) === 0
            ? `${one.c.name}${step}`
            : Array.isArray(was)
              ? [
                  [...was, row],
                  was.slice(1),
                  was.map((x, i) => (i ? x : { ...x, a: step })),
                  was.map((x, i) => (i ? x : { ...x, b: step })),
                ][r(4)]
              : [row];
        put(one.c, key, value, r(3) === 0);
        await flush();
      } else if (act < 12) {
        // refused, admitted elsewhere, then over the refused one before its answer is read
        const key = KEYS[r(2)];
        w.allowBumps(false);
        put(one.c, key, [{ id: step }], true);
        put(one.c, key === 'title' ? 'other' : 'title', `${step}`);
        await one.send();
        w.allowBumps(true);
        put(one.c, key, [{ id: step }, { id: step + 100 }]);
        await one.send(r(2));
      } else if (act < 15) await one.send(1 + r(3));
      else if (act < 17) {
        one.c.link().toClient();
        await flush();
      } else if (act < 19) w.allowBumps(r(2) === 0);
      else if (r(3) === 0) w.cut();
      else await w.pump();
    }
    const doc = await agree(w, `seed ${seed}`);
    await w.restart();
    expect(await agree(w, `seed ${seed}, restored`)).toEqual(doc);
    for (const { cited: n } of all) cited += n;
  }
  expect(cited).toBeGreaterThan(10);
});
