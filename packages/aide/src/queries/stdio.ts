// A minimal MCP server over stdio (newline-delimited JSON-RPC 2.0), with no dependencies.
import { createInterface } from 'node:readline';

export interface Tool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
}

export interface ServeOptions {
  readonly name: string;
  readonly tools: readonly Tool[];
  readonly call: (
    tool: string,
    args: Record<string, unknown>,
  ) => { readonly text: string; readonly isError: boolean };
  readonly write?: (line: string) => void;
}

const content = (value: string, isError = false) => ({
  content: [{ type: 'text', text: value }],
  isError,
});

/** Handles one JSON-RPC line; returns the reply, or undefined for a notification. */
export const handler = ({ name, tools, call }: ServeOptions) => {
  const methods: Record<
    string,
    (params: Record<string, unknown> | undefined) => unknown
  > = {
    initialize: (params) => ({
      protocolVersion:
        typeof params?.['protocolVersion'] === 'string'
          ? params['protocolVersion']
          : '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name, version: '0.0.0' },
    }),
    ping: () => ({}),
    'tools/list': () => ({ tools }),
    'tools/call': (params) => {
      const tool = typeof params?.['name'] === 'string' ? params['name'] : '';
      if (!tools.some((t) => t.name === tool))
        return content(`unknown tool ${tool}`, true);
      try {
        const args = params?.['arguments'];
        const result = call(tool, (args ?? {}) as Record<string, unknown>);
        return content(result.text, result.isError);
      } catch (e) {
        return content(
          `tool failed: ${e instanceof Error ? e.message : String(e)}`,
          true,
        );
      }
    },
  };
  return (line: string): unknown => {
    if (!line.trim()) return undefined;
    let message: {
      id?: unknown;
      method?: unknown;
      params?: Record<string, unknown>;
    };
    try {
      message = JSON.parse(line) as typeof message;
    } catch {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'parse error' },
      };
    }
    const { id, method, params } = message;
    if (id === undefined) return undefined;
    const run = typeof method === 'string' ? methods[method] : undefined;
    if (!run) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `method not found: ${String(method)}` },
      };
    }
    return { jsonrpc: '2.0', id, result: run(params) };
  };
};

export const serve = (options: ServeOptions) => {
  const handle = handler(options);
  const write = options.write ?? ((line: string) => process.stdout.write(line));
  createInterface({ input: process.stdin }).on('line', (line) => {
    const reply = handle(line);
    if (reply !== undefined) write(`${JSON.stringify(reply)}\n`);
  });
};
