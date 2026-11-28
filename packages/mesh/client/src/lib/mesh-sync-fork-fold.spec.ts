import { TestBed } from '@angular/core/testing';
import { createRelay } from '@mmstack/mesh-protocol';
import { store, type WritableSignalStore } from '@mmstack/primitives/core';
import { meshSync } from './mesh-sync';
import { directTransport } from './transport';

type Doc = { v: number };
const policies = [
  {
    path: ['v'],
    merge: (_a: unknown, mine: unknown, theirs: unknown) =>
      Math.max(mine as number, theirs as number),
  },
];

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) {
    await Promise.resolve();
    TestBed.tick();
  }
}

const peer = (relay: ReturnType<typeof createRelay>, writer: string) =>
  TestBed.runInInjectionContext(() => {
    const s = store<Doc>({ v: 0 }) as WritableSignalStore<Doc>;
    return {
      s,
      mesh: meshSync(s, {
        room: 'm',
        writer,
        transport: directTransport(relay, { writer }),
        policies,
      }),
    };
  });

describe('meshSync fork: a commit whose fold keeps the value the register already had', () => {
  it('under a fold that is not last-writer-wins the committing tab shows the fold, like the room', async () => {
    const relay = createRelay();
    const a = peer(relay, 'wa');
    await settle();
    const b = peer(relay, 'wb');
    await settle();
    const fork = b.mesh.fork();
    a.s.update((d) => ({ ...d, v: 9 }));
    TestBed.tick();
    await settle();
    expect(b.s().v).toBe(9);
    (fork.store as unknown as WritableSignalStore<Doc>).update((d) => ({
      ...d,
      v: 3,
    }));
    fork.commit();
    await settle();
    expect(a.s().v).toBe(9);
    expect(b.s().v).toBe(9);
    a.mesh.close();
    b.mesh.close();
  });
});
