import { TestBed } from '@angular/core/testing';
import { createRelay, type Relay } from '@mmstack/mesh-protocol';
import { store } from '@mmstack/primitives/core';
import { meshSync } from './mesh-sync';
import { directTransport } from './transport';

// Where a structured clone comes back from another realm (an iframe's, or a test environment's),
// every record the journal reads back is plain data this realm did not make.
const otherRealm = Object.create(null) as object;
const cloneInAnotherRealm = <T>(value: T): T => {
  if (Array.isArray(value)) return value.map(cloneInAnotherRealm) as T;
  if (typeof value !== 'object' || value === null) return value;
  const copy = Object.create(otherRealm) as Record<string, unknown>;
  for (const k of Object.keys(value))
    copy[k] = cloneInAnotherRealm((value as Record<string, unknown>)[k]);
  return copy as T;
};

type State = { v: { list?: unknown } };

describe('meshSync where a structured clone comes from another realm', () => {
  beforeEach(() => {
    vi.stubGlobal('structuredClone', cloneInAnotherRealm);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const peer = (relay: Relay, writer: string) =>
    TestBed.runInInjectionContext(() => {
      const s = store<State>({ v: {} });
      const mesh = meshSync(s, {
        room: 'r',
        writer,
        transport: directTransport(relay, { writer }),
      });
      return { s, mesh };
    });
  const flush = async (rounds = 30): Promise<void> => {
    for (let i = 0; i < rounds; i++) {
      await Promise.resolve();
      TestBed.tick();
    }
  };

  it('the clone is of another realm here', () => {
    const made = structuredClone({ a: [{}] });
    expect(Object.getPrototypeOf(made)).not.toBe(Object.prototype);
    expect(made).toEqual({ a: [{}] });
  });

  it.each<[string, unknown]>([
    ['an empty array', []],
    ['an array of strings', ['a']],
    ['an array of rows', [{ id: '1', at: { x: 1 } }]],
    ['no array', 'a'],
  ])('a write of %s reaches a peer', async (_what, list) => {
    const relay = createRelay();
    const a = peer(relay, 'wa');
    const b = peer(relay, 'wb');
    await flush();

    a.s.v.set({ list });
    await flush();

    expect(a.mesh.status()).toBe('live');
    expect(b.mesh.status()).toBe('live');
    expect(b.s()).toEqual({ v: { list } });
    a.mesh.close();
    b.mesh.close();
  });

  it('two peers that each change a field of one row keep both', async () => {
    const relay = createRelay();
    const a = peer(relay, 'wa');
    await flush();
    a.s.v.set({ list: [{ id: '1', a: 0, b: 0 }] });
    await flush();
    const b = peer(relay, 'wb');
    await flush();

    a.s.v.set({ list: [{ id: '1', a: 1, b: 0 }] });
    b.s.v.set({ list: [{ id: '1', a: 0, b: 2 }] });
    await flush();

    expect(a.mesh.status()).toBe('live');
    expect(b.mesh.status()).toBe('live');
    expect(a.s()).toEqual(b.s());
    a.mesh.close();
    b.mesh.close();
  });
});
