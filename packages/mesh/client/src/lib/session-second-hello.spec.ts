/**
 * A client that says hello again on its connection while the relay still waits for storage with the
 * answer to one of its writes: it does not send that write again, so the answer has to reach it.
 */
import {
  flush,
  originsWorld,
  type OriginsClient,
  type OriginsWorld,
} from './testing/origins-world';

/** `a` has two writes the room refuses. It hears of the first and says hello again. */
const secondHello = async () => {
  const w = originsWorld({ waits: true });
  const b = await w.client('b');
  await w.pump();
  b.set('title', 'b');
  await w.pump();
  const a = await w.client('a');
  await w.pump();
  const raise = (key: 'title' | 'other', value: string): void => {
    a.sync.override(() => a.doc[key].set(value));
    a.sync.flush();
  };
  raise('title', 'refused');
  await a.sendAll();
  raise('other', 'refused too');
  await a.sendAll();
  w.owed.shift()?.();
  await flush();
  while (a.link().down.length) {
    a.link().toClient();
    await flush();
  }
  expect(told(a)).toEqual(['1 epoch-bump']);
  expect(a.link().up.map((m) => m.t)).toContain('hello');
  await a.sendAll();
  expect(w.owed).toHaveLength(1);
  return { w, a, b };
};
const told = (c: OriginsClient): string[] =>
  c.verdicts.map((v) => `${v.version} ${v.verdict}`);
const agree = async (
  w: OriginsWorld,
  a: OriginsClient,
  b: OriginsClient,
): Promise<void> => {
  await w.pump();
  expect(told(a)).toEqual(['1 epoch-bump', '2 epoch-bump']);
  expect(a.session.status()).toBe('live');
  expect(a.session.hasUnacked()).toBe(false);
  expect(a.session.snapshotOwed()).toBe(false);
  expect(a.doc()).toEqual({ title: 'b', other: 'i', items: {} });
  expect(b.doc()).toEqual(a.doc());
  expect(a.links).toHaveLength(1);
  expect(w.faults).toEqual([]);
};

describe('a refusal that waited for storage while its client said hello again', () => {
  it('is heard: nothing stays pending and the refused value leaves the screen', async () => {
    const { w, a, b } = await secondHello();
    await agree(w, a, b);
  });

  it('is taken after the new welcome as well', async () => {
    const { w, a, b } = await secondHello();
    w.owed.shift()?.();
    await flush();
    const { down } = a.link();
    const at = down.findIndex((m) => m.t === 'drop');
    const [verdict] = down.splice(at, 1);
    expect(down.map((m) => m.t)).toContain('welcome');
    down.push(verdict);
    await agree(w, a, b);
  });

  it('on a new connection the write is sent again, and answered there', async () => {
    const { w, a, b } = await secondHello();
    await a.leave(0);
    await w.pump();
    expect(told(a)).toEqual(['1 epoch-bump', '2 epoch-bump']);
    expect(a.session.hasUnacked()).toBe(false);
    expect(a.doc()).toEqual({ title: 'b', other: 'i', items: {} });
    expect(b.doc()).toEqual(a.doc());
    expect(a.links.length).toBeGreaterThan(1);
    expect(w.faults).toEqual([]);
  });
});
