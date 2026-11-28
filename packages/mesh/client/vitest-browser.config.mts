import { playwright } from '@vitest/browser-playwright';
import { type Plugin } from 'vite';
import { defineConfig } from 'vitest/config';

type BrowserBlock = {
  provider?: { name?: string };
  instances?: { browser: string }[];
};

// Headless Chromium hides host ICE candidates behind mDNS names it cannot resolve, so two
// real RTCPeerConnections on loopback never connect. The builder builds the provider without
// launch args, so Chromium-only runs get one that carries the two flags.
const loopbackIce: Plugin = {
  name: 'mesh:loopback-ice',
  config(config) {
    const browser = (config as { test?: { browser?: BrowserBlock } }).test
      ?.browser;
    if (browser?.provider?.name !== 'playwright') return;
    if (!browser.instances?.every((i) => i.browser === 'chromium')) return;
    browser.provider = playwright({
      contextOptions: { colorScheme: null },
      launchOptions: {
        args: [
          '--disable-features=WebRtcHideLocalIpsWithMdns',
          '--force-webrtc-ip-handling-policy=default',
        ],
      },
    });
  },
};

// The browser specs talk to a real node WebSocket relay, started once per run on a free port.
export default defineConfig({
  plugins: [loopbackIce],
  resolve: { tsconfigPaths: true },
  test: {
    globalSetup: ['packages/mesh/client/src/lib/testing/relay.global-setup.ts'],
  },
});
