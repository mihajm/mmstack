import { Injector, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { createWorkerHost } from '@mmstack/worker/host';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { manualLink } from '../testing/harness';
import { connectWorker } from './connect-worker';
import { workerStore } from './worker-store';

type Doc = { a: number; b: number; c?: unknown };

async function setup() {
  const injector = TestBed.inject(Injector);
  const doc = signal<Doc>({ a: 0, b: 0 });
  const host = createWorkerHost({ stores: { doc } });
  const lines: ReturnType<typeof manualLink>[] = [];
  const worker = connectWorker(
    () => {
      const link = manualLink();
      lines.push(link);
      host.connect(link.host);
      return link.client;
    },
    { injector, restart: 'manual' },
  );
  const replica = workerStore<Doc>(worker, 'doc', { injector });
  const settle = async () => {
    await lines[0].task();
    await lines[lines.length - 1].pump();
  };
  await settle();
  const seen: number[] = [];
  const edit = async (change: Partial<Doc>) => {
    replica.store.update((d) => ({ ...d, ...change }));
    await lines[0].task();
    seen.push(replica.heldWrites());
  };
  return { doc, worker, replica, lines, settle, edit, seen };
}

describe('heldWrites', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('is 0 while the replica is live, before a write is answered as well', async () => {
    const { replica, edit, seen, settle } = await setup();
    await edit({ a: 1 });
    void replica.write((d) => d.a.set(2));
    seen.push(replica.heldWrites());
    await settle();
    expect([...seen, replica.heldWrites()]).toEqual([0, 0, 0]);
  });

  it('rises with each write made while the worker is down, and is 0 once they were sent', async () => {
    const { doc, worker, replica, edit, seen, settle } = await setup();
    worker.restart();
    await edit({ a: 1 });
    await edit({ a: 2 });
    await edit({ b: 3 });
    expect(seen).toEqual([1, 2, 3]);
    expect(replica.failedWrites()).toEqual([]);
    await settle();
    expect(replica.heldWrites()).toBe(0);
    expect(doc()).toEqual({ a: 2, b: 3 });
  });

  it('counts edits and write() calls that leave together once', async () => {
    const { replica, lines, settle, doc } = await setup();
    replica.store.c.set(() => 1); // cannot be sent: the replica asks for a checkpoint
    await lines[0].task();
    const outer = replica.write((d) => {
      d.a.set(1);
      void replica.write((inner) => inner.b.set(2));
    });
    expect(replica.heldWrites()).toBe(1);
    await settle();
    await outer;
    expect(replica.heldWrites()).toBe(0);
    expect(doc()).toEqual({ a: 1, b: 2 });
  });

  it('after a refused write, counts what is made until the checkpoint has loaded', async () => {
    const { replica, lines, edit, seen, settle, doc } = await setup();
    const line = lines[0];
    await edit({ a: 1 });
    const sent = line.up.pop();
    if (sent?.type !== 'store:sync') throw new Error('no write was sent');
    line.up.push({ ...sent, env: { ...sent.env, proto: -1 } });
    line.deliver('up');
    line.deliver('down');
    expect(replica.failedWrites()).toHaveLength(1);
    await edit({ b: 1 });
    await edit({ b: 2 });
    expect(seen).toEqual([0, 1, 2]);
    await settle();
    expect(replica.heldWrites()).toBe(0);
    expect(doc()).toEqual({ a: 0, b: 2 });
  });

  it('no longer counts a held write() once the connection dropped, and still counts a store write', async () => {
    const { worker, replica, lines, edit } = await setup();
    replica.store.c.set(() => 1);
    await lines[0].task();
    await edit({ a: 1 });
    const held = replica.write((d) => d.a.set(2)).catch((e: Error) => e.name);
    expect(replica.heldWrites()).toBe(2);
    worker.restart();
    expect(replica.heldWrites()).toBe(1);
    expect(await held).toBe('WorkerCrashedError');
  });

  it('keeps the number of what was dropped unsent when the replica is destroyed', async () => {
    const { worker, replica, edit } = await setup();
    worker.destroy();
    await edit({ a: 1 });
    replica.destroy();
    expect(replica.heldWrites()).toBe(1);
  });
});
