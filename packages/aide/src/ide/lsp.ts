// A short-lived TypeScript 7 language server (`tsc --lsp --stdio`) for one call: started, used, and
// stopped (shutdown, exit, then a process-group kill) before the call returns, also on failure.
// Framing is LSP's `Content-Length` header over stdio, written by hand.
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { node } from './proc.ts';
import { TSC, WRONG_COMPILER } from './tsc.ts';

export interface Lsp {
  request(method: string, params: unknown): Promise<unknown>;
  notify(method: string, params: unknown): void;
}

/** Preferences sent through initializationOptions and every workspace/configuration answer. */
export const SETTINGS = {
  preferences: { useAliasesForRenames: false },
  providePrefixAndSuffixTextForRename: false,
};

/** Every language-server pid this process started, for the no-stray-process tests. */
export const lspPids: number[] = [];

export const uri = (path: string) => pathToFileURL(path).href;

const DEFAULT_TIMEOUT_MS = 60_000;

/** Answers the server's requests to the client: configuration gets SETTINGS, anything else null. */
const answer = (method: string, params: unknown): unknown => {
  if (method === 'workspace/configuration') {
    const items =
      (params as { items?: readonly unknown[] } | null)?.items ?? [];
    return items.map(() => SETTINGS);
  }
  return null;
};

export const withServer = async <T>(
  root: string,
  use: (lsp: Lsp) => Promise<T>,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<T> => {
  if (WRONG_COMPILER) throw new Error(WRONG_COMPILER);
  const child = spawn(TSC, ['--lsp', '--stdio'], {
    cwd: root,
    detached: true,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  if (child.pid) lspPids.push(child.pid);
  let exited = false;
  let closed = () => {};
  const gone = new Promise<void>((done) => {
    closed = done;
  });
  child.on('close', () => {
    exited = true;
    closed();
    for (const { fail } of pending.values())
      fail(new Error('language server exited'));
    pending.clear();
  });
  child.on('error', () => {
    exited = true;
  });
  const pending = new Map<
    number,
    { ok: (v: unknown) => void; fail: (e: Error) => void }
  >();
  let nextId = 1;
  const send = (message: Record<string, unknown>) => {
    const body = JSON.stringify({ jsonrpc: '2.0', ...message });
    child.stdin?.write(
      `Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`,
    );
  };
  let buffer = Buffer.concat([]);
  child.stdout.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk as unknown as Uint8Array]);
    for (;;) {
      // The header is ASCII, so its character offsets are byte offsets.
      const head = Buffer.concat([buffer.subarray(0, 256)]).toString('utf8');
      const headerEnd = head.indexOf('\r\n\r\n');
      if (headerEnd < 0) return;
      const length = Number(
        /Content-Length: (\d+)/i.exec(head.slice(0, headerEnd))?.[1] ?? -1,
      );
      const start = headerEnd + 4;
      if (length < 0 || buffer.length < start + length) return;
      const body = buffer.subarray(start, start + length);
      buffer = Buffer.concat([buffer.subarray(start + length)]);
      const message = JSON.parse(Buffer.concat([body]).toString('utf8')) as {
        id?: number;
        method?: string;
        params?: unknown;
        result?: unknown;
        error?: { message?: string };
      };
      if (message.method && message.id !== undefined) {
        send({
          id: message.id,
          result: answer(message.method, message.params),
        });
      } else if (message.id !== undefined && !message.method) {
        const waiter = pending.get(message.id);
        pending.delete(message.id);
        if (message.error)
          waiter?.fail(new Error(message.error.message ?? 'request failed'));
        else waiter?.ok(message.result);
      }
    }
  });
  const lsp: Lsp = {
    request: (method, params) =>
      new Promise((ok, fail) => {
        if (exited) {
          fail(new Error('language server exited'));
          return;
        }
        const id = nextId++;
        pending.set(id, { ok, fail });
        send({ id, method, params });
      }),
    notify: (method, params) => send({ method, params }),
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, fail) => {
    timer = setTimeout(
      () => fail(new Error(`language server call over ${timeoutMs} ms`)),
      timeoutMs,
    );
  });
  try {
    const work = (async () => {
      await lsp.request('initialize', {
        processId: process.pid,
        rootUri: uri(root),
        workspaceFolders: [{ uri: uri(root), name: 'root' }],
        initializationOptions: SETTINGS,
        capabilities: {
          workspace: {
            configuration: true,
            workspaceEdit: { documentChanges: false },
            fileOperations: { willRename: true },
          },
          textDocument: { rename: { prepareSupport: true } },
        },
      });
      lsp.notify('initialized', {});
      lsp.notify('workspace/didChangeConfiguration', {
        settings: { 'js/ts': SETTINGS, typescript: SETTINGS },
      });
      return use(lsp);
    })();
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
    if (!exited) {
      const bye = lsp.request('shutdown', null).catch(() => undefined);
      await Promise.race([
        bye,
        new Promise((done) => setTimeout(() => done(undefined), 1000)),
      ]);
      lsp.notify('exit', null);
    }
    try {
      if (child.pid) node.kill(-child.pid, 'SIGKILL');
    } catch {
      // already gone
    }
    // The kill is asynchronous: return only once the server is gone (or a second has passed).
    let wait: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      gone,
      new Promise<void>((done) => {
        wait = setTimeout(done, 1000);
      }),
    ]);
    clearTimeout(wait);
  }
};
