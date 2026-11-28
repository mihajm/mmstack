import { createRelay, pathPrefixAcl } from '@mmstack/mesh-protocol';
import { createServer } from 'node:http';
import { type AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';

export type RelayFrameTally = {
  hello: number;
  env: number;
  presence: number;
  signal: number;
};

export type RunningRelay = {
  readonly port: number;
  close(): Promise<void>;
};

/**
 * A real `createRelay` over a node WebSocket server, for the browser specs. A client names
 * itself with `?writer=` and `?kind=` on the socket URL. Humans write the whole store, an
 * agent only the `agent/*` subtree; a write outside it trips the relay and ejects the agent.
 *
 * `GET /stats` returns the inbound client frame kinds per room, so a spec can prove that
 * state went peer to peer (signal frames, no env frames). Port 0 picks a free port.
 */
export function startRelay(port = 0): Promise<RunningRelay> {
  const relay = createRelay({
    policy: pathPrefixAcl([
      { prefix: [], allow: (ctx) => ctx.kind !== 'agent' },
      { prefix: ['agent'], allow: (ctx) => ctx.kind === 'agent' },
    ]),
  });
  const stats: Record<string, RelayFrameTally> = Object.create(null);

  const http = createServer((req, res) => {
    // the specs fetch from the vitest page, another origin
    res.setHeader('access-control-allow-origin', '*');
    if ((req.url ?? '').startsWith('/stats')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(stats));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('mesh relay up');
  });

  const wss = new WebSocketServer({ server: http });
  wss.on('connection', (ws, req) => {
    const params = new URL(req.url ?? '/', 'http://x').searchParams;
    const conn = relay.connect(
      { send: (m) => ws.send(JSON.stringify(m)), close: () => ws.close() },
      {
        writer: params.get('writer') ?? 'anon',
        kind: params.get('kind') ?? 'human',
      },
    );
    ws.on('message', (data) => {
      let msg: { room?: string; t?: string };
      try {
        msg = JSON.parse(String(data)) as typeof msg;
      } catch {
        return;
      }
      const room = (stats[msg?.room ?? '?'] ??= {
        hello: 0,
        env: 0,
        presence: 0,
        signal: 0,
      });
      const kind = msg?.t as keyof RelayFrameTally | undefined;
      if (kind && kind in room) room[kind]++;
      conn.receive(msg as Parameters<typeof conn.receive>[0]);
    });
    ws.on('close', () => conn.disconnect());
    ws.on('error', () => undefined);
  });

  return new Promise((resolve) => {
    http.listen(port, '127.0.0.1', () => {
      resolve({
        port: (http.address() as AddressInfo).port,
        close: () =>
          new Promise<void>((done) => {
            for (const client of wss.clients) client.terminate();
            wss.close();
            http.close(() => done());
          }),
      });
    });
  });
}
