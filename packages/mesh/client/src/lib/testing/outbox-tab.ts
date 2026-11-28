import {
  createEnvironmentInjector,
  type EnvironmentInjector,
  platformCore,
  provideZonelessChangeDetection,
  ɵINJECTOR_SCOPE as INJECTOR_SCOPE,
} from '@angular/core';
import { journalStore, store, type JournalStore } from '@mmstack/primitives';

import { meshSync } from '../mesh-sync';
import { webSocketTransport } from '../transport';

/**
 * A second browsing context for the outbox lock spec: a same-origin iframe loads this module
 * and runs one `meshSync` with a durable outbox. Removing the iframe ends its document the way
 * closing a tab does, so the browser, not the client, releases its Web Lock.
 *
 * Parameters ride on the module URL; the parent reads `window.outboxTab.status()`.
 */
const read = (k: string): unknown => {
  const raw = localStorage.getItem(k);
  return raw === null ? undefined : JSON.parse(raw);
};
export const localStorageStore: JournalStore = journalStore({
  get: read,
  update: (k, f) => {
    localStorage.setItem(k, JSON.stringify(f(read(k))));
  },
  del: (k) => {
    localStorage.removeItem(k);
  },
});

const params = new URL(import.meta.url).searchParams;
const room = params.get('room');
const key = params.get('key');
const writer = params.get('writer');
const socket = params.get('socket');

if (room && key && writer && socket) {
  // Vite serves this module with unlinked Angular packages, so only @angular/core (fully
  // compiled) may run here: a root injector on the core platform, no browser platform.
  const injector = createEnvironmentInjector(
    [
      provideZonelessChangeDetection(),
      { provide: INJECTOR_SCOPE, useValue: 'root' },
    ],
    platformCore().injector as EnvironmentInjector,
  );
  const doc = store({ title: 'shared' }, { injector });
  const mesh = meshSync(doc, {
    room,
    writer,
    transport: webSocketTransport(socket),
    injector,
    outbox: { key, store: localStorageStore, crossTab: 'queue' },
  });
  (window as unknown as { outboxTab: unknown }).outboxTab = {
    status: () => mesh.status(),
  };
}
