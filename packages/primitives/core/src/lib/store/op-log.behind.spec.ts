import { computed } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { opLog, type OpBatch } from './op-log';
import { opSync, type OpEnvelope } from './op-sync';
import { store } from './store';

type Doc = { title: string; meta: { n: number } };
const initial = (): Doc => ({ title: 'init', meta: { n: 0 } });

describe('opLog behind', () => {
  const setup = () =>
    TestBed.runInInjectionContext(() => {
      const s = store<Doc>(initial());
      const batches: OpBatch[] = [];
      const log = opLog(s, { origin: 'test' });
      log.subscribe((b) => batches.push(b));
      return { s, log, batches };
    });

  it('reads false with nothing written, true from a write until the log takes it up', () => {
    const { s, log, batches } = setup();
    expect(log.behind()).toBe(false);

    s.title.set('a');
    expect(log.behind()).toBe(true);
    expect(batches).toHaveLength(0);

    log.flush();
    expect(log.behind()).toBe(false);
    expect(batches).toHaveLength(1);
  });

  it('the driver run settles it as a flush does', () => {
    const { s, log, batches } = setup();
    s.title.set('a');
    expect(log.behind()).toBe(true);
    TestBed.tick();
    expect(log.behind()).toBe(false);
    expect(batches).toHaveLength(1);
  });

  it('a write that changes no value reads true until the next emission, which emits nothing', () => {
    const { s, log, batches } = setup();
    s.set(initial());
    expect(log.behind()).toBe(true);
    log.flush();
    expect(log.behind()).toBe(false);
    expect(batches).toHaveLength(0);
  });

  it('an applied batch leaves it false, and a pending write under it is emitted first', () => {
    const { s, log, batches } = setup();
    log.apply([{ kind: 'set', path: ['title'], next: 'remote' }]);
    expect(log.behind()).toBe(false);
    expect(batches).toHaveLength(0);

    s.meta.n.set(1);
    expect(log.behind()).toBe(true);
    log.apply([{ kind: 'set', path: ['title'], next: 'remote-2' }]);
    expect(log.behind()).toBe(false);
    expect(batches).toHaveLength(1);
    expect(s()).toEqual({ title: 'remote-2', meta: { n: 1 } });
  });

  it('is reactive: a dependent recomputes at the write and at the emission, and at nothing else', () => {
    const { s, log } = setup();
    let runs = 0;
    const seen = computed(() => {
      runs++;
      return log.behind();
    });
    expect(seen()).toBe(false);
    expect(seen()).toBe(false);
    expect(runs).toBe(1);

    s.title.set('a');
    expect(seen()).toBe(true);
    expect(runs).toBe(2);

    log.flush();
    expect(seen()).toBe(false);
    expect(runs).toBe(3);

    log.flush();
    expect(seen()).toBe(false);
    expect(runs).toBe(3);
  });
});

describe('opSync behind', () => {
  const replica = (writer: string) =>
    TestBed.runInInjectionContext(() => {
      const s = store<Doc>(initial());
      const sync = opSync(s, { writer });
      const told: OpEnvelope[] = [];
      sync.subscribe((env) => told.push(env));
      return { s, sync, told };
    });

  it('reads true from a write until its envelope reaches a subscriber', () => {
    const a = replica('a');
    expect(a.sync.behind()).toBe(false);

    a.s.title.set('mine');
    expect(a.sync.behind()).toBe(true);
    expect(a.told).toHaveLength(0);

    a.sync.flush();
    expect(a.sync.behind()).toBe(false);
    expect(a.told).toHaveLength(1);
  });

  it('a write taken up during a receive stays behind until its envelope is delivered', () => {
    const a = replica('a');
    const b = replica('b');
    b.s.meta.n.set(7);
    b.sync.flush();
    const remote = b.told[0];

    a.s.title.set('mine');
    a.sync.receive(remote);
    // the engine took the write up inside the receive and holds its envelope for the next tick
    expect(a.s()).toEqual({ title: 'mine', meta: { n: 7 } });
    expect(a.told).toHaveLength(0);
    expect(a.sync.behind()).toBe(true);

    TestBed.tick();
    expect(a.told).toHaveLength(1);
    expect(a.sync.behind()).toBe(false);
  });

  it('flush settles a held envelope too', () => {
    const a = replica('a');
    const b = replica('b');
    b.s.meta.n.set(7);
    b.sync.flush();

    a.s.title.set('mine');
    a.sync.receive(b.told[0]);
    expect(a.sync.behind()).toBe(true);
    a.sync.flush();
    expect(a.told).toHaveLength(1);
    expect(a.sync.behind()).toBe(false);
  });

  it('a received envelope alone never reads as behind', () => {
    const a = replica('a');
    const b = replica('b');
    b.s.meta.n.set(7);
    b.sync.flush();
    a.sync.receive(b.told[0]);
    expect(a.sync.behind()).toBe(false);
    expect(a.told).toHaveLength(0);
  });
});
