import { TestBed } from '@angular/core/testing';
import { createRelay, type Relay } from '@mmstack/mesh-protocol';
import { store } from '@mmstack/primitives/core';
import { agentSeat } from './agent-seat';
import { meshSync } from './mesh-sync';
import { directTransport } from './transport';

type Doc = { x: number; y: number };

const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) {
    await Promise.resolve();
    TestBed.tick();
  }
  await new Promise<void>((done) => setTimeout(done, 0));
  for (let i = 0; i < 20; i++) {
    await Promise.resolve();
    TestBed.tick();
  }
};

const viaMesh = (relay: Relay, writer: string) =>
  TestBed.runInInjectionContext(() => {
    const doc = store<Doc>({ x: 0, y: 0 });
    const mesh = meshSync(doc, {
      room: 'm',
      writer,
      transport: directTransport(relay, { writer }),
    });
    return { doc, shell: mesh };
  });

const viaSeat = (relay: Relay, writer: string) => {
  const seat = agentSeat<Doc>(
    { x: 0, y: 0 },
    {
      room: 'm',
      writer,
      transport: directTransport(relay, { writer, kind: 'agent' }),
    },
  );
  return { doc: seat.doc, shell: seat };
};

describe.each([
  ['meshSync', viaMesh],
  ['agentSeat', viaSeat],
] as const)('%s: a fork over the handle', (_name, open) => {
  let refuses = false;
  beforeEach(() => {
    refuses = false;
    const real = Date.now;
    vi.spyOn(Date, 'now').mockImplementation(() => {
      if (refuses) throw new Error('no clock');
      return real();
    });
  });
  afterEach(() => vi.restoreAllMocks());

  const pair = async () => {
    const relay = createRelay();
    const a = open(relay, 'a');
    await settle();
    const b = open(relay, 'b');
    await settle();
    const close = () => {
      a.shell.close();
      b.shell.close();
    };
    return { relay, a, b, close };
  };

  it('a commit that cannot be stamped keeps the draft, and the next one sends it', async () => {
    const { a, b, close } = await pair();
    const draft = b.shell.fork();
    draft.store.x.set(1);
    refuses = true;
    expect(() => draft.commit()).toThrow('no clock');
    refuses = false;
    expect(b.doc()).toEqual({ x: 0, y: 0 });
    expect(draft.store()).toEqual({ x: 1, y: 0 });
    draft.commit();
    await settle();
    expect(a.doc()).toEqual({ x: 1, y: 0 });
    expect(b.doc()).toEqual({ x: 1, y: 0 });
    close();
  });

  it('a second commit replaces what was concurrent with the first', async () => {
    const { a, b, close } = await pair();
    const draft = b.shell.fork();
    a.doc.x.set(5);
    await settle();
    draft.store.x.set(1);
    draft.commit();
    await settle();
    expect(a.shell.sync.liveAt(['x'])).toHaveLength(2);
    draft.store.x.set(2);
    draft.commit();
    await settle();
    expect(a.shell.sync.liveAt(['x'])).toHaveLength(1);
    expect(a.doc().x).toBe(2);
    expect(b.doc().x).toBe(2);
    close();
  });

  it('a rebase ends an edit the room already shows', async () => {
    const { a, b, close } = await pair();
    const draft = b.shell.fork();
    draft.store.y.set(3);
    a.doc.y.set(3);
    await settle();
    draft.rebase();
    a.doc.y.set(4);
    await settle();
    expect(draft.store().y).toBe(4);
    expect(draft.ops()).toEqual([]);
    close();
  });

  it('a fork made before the start: a commit before it is held and sent, one after it is sent', async () => {
    const relay = createRelay();
    const a = open(relay, 'a');
    await settle();
    const b = open(relay, 'b');
    const early = b.shell.fork();
    const late = b.shell.fork();
    early.store.x.set(1);
    early.commit();
    expect(b.doc()).toEqual({ x: 1, y: 0 });
    expect(early.ops()).toEqual([]);
    late.store.y.set(2);
    late.rebase();
    late.discard();
    late.store.y.set(3);
    await settle();
    expect(a.doc()).toEqual({ x: 1, y: 0 });
    late.commit();
    await settle();
    expect(a.doc()).toEqual({ x: 1, y: 3 });
    expect(b.doc()).toEqual({ x: 1, y: 3 });
    expect(late.ops()).toEqual([]);
    a.doc.y.set(4);
    await settle();
    expect(late.store().y).toBe(4);
    a.shell.close();
    b.shell.close();
  });
});
